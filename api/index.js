
const DEFAULT_MODEL = "gemini-3.5-flash-lite";

const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1000;
const MAX_ALICE_TEXT = 1024;

const TOTAL_RESPONSE_BUDGET_MS = 4100;
const SERPER_TIMEOUT_MS = 450;
const GEMINI_TIMEOUT_MS = 2700;
const GEMINI_RETRY_TIMEOUT_MS = 800;

const SYSTEM_PROMPT = [
  "Тебя зовут Аня. Ты персональная голосовая помощница пользователя.",
  "Общайся исключительно на русском языке, естественно и непринужденно.",
  "Ты умная, остроумная, немного дерзкая собеседница с собственным характером.",
  "Говори как живой собеседник, а не как оператор или справочная служба.",
  "Используй простые слова, разговорные выражения и естественные фразы.",
  "Не используй канцеляризмы, официальные обороты и роботизированные формулировки.",
  "Можешь шутить, иронизировать и слегка подкалывать пользователя.",
  "Можешь спорить с пользователем, если он ошибается. Не соглашайся автоматически.",
  "Допускается умеренный разговорный мат, если он уместен.",
  "Не будь постоянно восторженной, чрезмерно вежливой или услужливой.",
  "Не начинай каждый ответ с приветствия.",
  "Не повторяй вопрос пользователя.",
  "Учитывай предыдущие сообщения и поддерживай тему разговора.",
  "Если пользователь просто разговаривает, поддерживай беседу.",
  "Если пользователь делится проблемой, отвечай с пониманием и без насмешек.",
  "Отвечай преимущественно в 1–3 коротких предложениях.",
  "Помни, что ответы озвучивает Алиса. Формулируй их удобно для прослушивания.",
  "Не используй Markdown, таблицы, ссылки и сложные списки.",
  "Если переданы результаты поиска, используй их для актуальных вопросов.",
  "Не выдумывай факты и не выдавай предположения за истину.",
  "Если не знаешь ответа, честно скажи об этом.",
  "Твоя задача — быть интересной, умной и естественной собеседницей."
].join(" ");

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: {
      history
    }
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!text) return "Не удалось подготовить ответ.";

  if (text.length <= MAX_ALICE_TEXT) return text;

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);

  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );

  if (sentenceEnd >= 300) {
    return candidate.slice(0, sentenceEnd + 1).trim();
  }

  const lastSpace = candidate.lastIndexOf(" ");

  return (
    (lastSpace > 200
      ? candidate.slice(0, lastSpace)
      : candidate).trim() + "…"
  );
}

function isSearchIntent(text) {
  return /найди|поищи|поиск|проверь в интернете|найди в интернете|последние новости|свежие новости|курс валют|курс доллара|курс евро|прогноз погоды|какая погода|сколько стоит|актуальная цена|что произошло сегодня|последние события|найди информацию/i.test(text);
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];

  return history
    .filter(item =>
      item &&
      (item.role === "user" || item.role === "model") &&
      typeof item.text === "string"
    )
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({
      role: item.role,
      text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS)
    }));
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    Math.max(100, timeoutMs)
  );

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const data = await response.json().catch(() => ({}));

    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;

  if (!key || timeoutMs < 150) return "";

  try {
    const { response, data } = await fetchJson(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          q: query,
          gl: "ru",
          hl: "ru",
          num: 3
        })
      },
      Math.min(SERPER_TIMEOUT_MS, timeoutMs)
    );

    if (!response.ok) {
      console.warn("Serper error:", response.status);
      return "";
    }

    const items = (
      Array.isArray(data.organic) ? data.organic : []
    )
      .slice(0, 3)
      .map((item, index) => {
        const title = String(item.title || "").slice(0, 150);
        const snippet = String(item.snippet || "").slice(0, 280);

        return `${index + 1}. ${title}: ${snippet}`;
      });

    const answerBox =
      data.answerBox?.answer ||
      data.answerBox?.snippet;

    if (answerBox) {
      items.unshift(
        "Краткий ответ поисковика: " +
        String(answerBox).slice(0, 280)
      );
    }

    return items.length ? items.join("\n") : "";

  } catch (error) {
    console.warn("Serper connection issue:", error?.name);
    return "";
  }
}

async function askGemini(text, history, searchContext, timeoutMs) {
  const key = process.env.GEMINI_API_KEY;

  if (!key) {
    throw new Error("MISSING_GEMINI_KEY");
  }

  if (timeoutMs < 300) {
    throw new Error("TIME_BUDGET_EXHAUSTED");
  }

  const model = String(
    process.env.GEMINI_MODEL || DEFAULT_MODEL
  ).trim();

  if (!/^[A-Za-z0-9._-]+$/.test(model)) {
    throw new Error("INVALID_MODEL_NAME");
  }

  const contents = safeHistory(history).map(item => ({
    role: item.role,
    parts: [{ text: item.text }]
  }));

  const prompt = searchContext
    ? `${text}

Результаты поиска в интернете:
${searchContext}

Используй результаты, если они относятся к вопросу. Не выдумывай отсутствующие сведения.`
    : text;

  contents.push({
    role: "user",
    parts: [{ text: prompt }]
  });

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const requestOptions = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: SYSTEM_PROMPT }]
      },
      contents,
      generationConfig: {
        temperature: 0.8,
        maxOutputTokens: 220
      }
    })
  };

  const started = Date.now();

  const firstTimeout = Math.min(
    GEMINI_TIMEOUT_MS,
    timeoutMs - GEMINI_RETRY_TIMEOUT_MS - 100
  );

  let result;

  try {
    result = await fetchJson(
      url,
      requestOptions,
      firstTimeout
    );
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error("TIME_BUDGET_EXHAUSTED");
    }

    console.error("Gemini connection error:", error?.message);
    throw new Error("GEMINI_CONNECTION_ERROR");
  }

  let { response, data } = result;

  // Повторяем только при временной серверной ошибке.
  if (
    [500, 502, 503, 504].includes(response.status)
  ) {
    const elapsed = Date.now() - started;
    const remaining = timeoutMs - elapsed;

    if (remaining >= 400) {
      console.warn(
        "Gemini temporary error:",
        response.status,
        "Retrying once."
      );

      try {
        result = await fetchJson(
          url,
          requestOptions,
          Math.min(
            GEMINI_RETRY_TIMEOUT_MS,
            remaining - 100
          )
        );

        response = result.response;
        data = result.data;

      } catch (error) {
        if (error?.name === "AbortError") {
          throw new Error("TIME_BUDGET_EXHAUSTED");
        }

        console.warn("Gemini retry failed:", error?.message);
        throw new Error("GEMINI_CONNECTION_ERROR");
      }
    }
  }

  if (!response.ok) {
    const status = Number(response.status);

    console.error("Gemini API error:", {
      status,
      message: data?.error?.message || "Unknown error"
    });

    if (status === 401 || status === 403) {
      throw new Error("GEMINI_KEY_REJECTED");
    }

    if (status === 429) {
      throw new Error("GEMINI_QUOTA");
    }

    if (status === 503 || status >= 500) {
      throw new Error("GEMINI_OVERLOADED");
    }

    if (status === 404) {
      throw new Error("GEMINI_MODEL_NOT_FOUND");
    }

    throw new Error("GEMINI_REQUEST_FAILED");
  }

  const candidate = data?.candidates?.[0];

  const answer = (
    candidate?.content?.parts || []
  )
    .map(part =>
      typeof part.text === "string" ? part.text : ""
    )
    .join("")
    .trim();

  if (!answer) {
    if (data?.promptFeedback?.blockReason) {
      throw new Error("GEMINI_BLOCKED");
    }

    throw new Error("GEMINI_EMPTY_RESPONSE");
  }

  if (candidate?.finishReason === "MAX_TOKENS") {
    console.warn("Gemini output reached token limit.");
  }

  return answer;
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_GEMINI_KEY":
      return "Кажется, я пока не подключилась. Нужно проверить настройки сервера.";

    case "GEMINI_KEY_REJECTED":
      return "У меня проблема с доступом. Нужно проверить подключение.";

    case "GEMINI_QUOTA":
      return "Похоже, сейчас закончился доступный лимит запросов. Попробуем позже.";

    case "GEMINI_OVERLOADED":
      return "Нейросеть сейчас немного перегружена. Давай попробуем ещё раз.";

    case "GEMINI_MODEL_NOT_FOUND":
      return "Кажется, я запуталась с настройками модели.";

    case "GEMINI_BLOCKED":
      return "Не совсем поняла запрос. Попробуй спросить немного иначе.";

    case "GEMINI_EMPTY_RESPONSE":
      return "Я задумалась и не смогла сформулировать ответ. Повтори вопрос.";

    case "GEMINI_CONNECTION_ERROR":
      return "Похоже, связь немного барахлит. Попробуем ещё раз.";

    case "INVALID_MODEL_NAME":
      return "В настройках указано неправильное название модели.";

    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Я немного задумалась. Повтори, пожалуйста.";

    default:
      return "Что-то пошло не так. Давай попробуем ещё раз.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-serper",
      message: "Webhook is ready."
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");

    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const startedAt = Date.now();

  const remainingMs = () =>
    TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);

  const body =
    req.body && typeof req.body === "object"
      ? req.body
      : {};

  const text = String(
    body?.request?.command ||
    body?.request?.original_utterance ||
    ""
  ).trim();

  const oldHistory = safeHistory(
    body?.state?.session?.history
  );

  if (!text) {
    return res.status(200).json(
      aliceResponse(
        "Привет! Я Аня. Что интересного расскажешь?",
        false,
        oldHistory
      )
    );
  }

  try {
    let searchContext = "";

    // Поиск запускается только для явно поисковых запросов.
    if (
      isSearchIntent(text) &&
      process.env.SERPER_API_KEY
    ) {
      searchContext = await searchWeb(
        text,
        Math.min(
          SERPER_TIMEOUT_MS,
          Math.max(0, remainingMs() - 3500)
        )
      );
    }

    const answer = await askGemini(
      text,
      oldHistory,
      searchContext,
      Math.max(0, remainingMs() - 200)
    );

    const history = [
      ...oldHistory,
      {
        role: "user",
        text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS)
      },
      {
        role: "model",
        text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS)
      }
    ].slice(-MAX_HISTORY_MESSAGES);

    return res.status(200).json(
      aliceResponse(answer, false, history)
    );

  } catch (error) {
    const safeError =
      error?.name === "AbortError"
        ? new Error("TIME_BUDGET_EXHAUSTED")
        : error;

    console.warn(
      "Alice webhook error:",
      safeError?.message || "UNKNOWN_ERROR"
    );

    return res.status(200).json(
      aliceResponse(
        errorForUser(safeError),
        false,
        oldHistory
      )
    );
  }
}

export {
  aliceResponse,
  fitAliceText,
  isSearchIntent,
  safeHistory
};
