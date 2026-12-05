
const DEFAULT_MODEL = "gemini-3.5-flash-lite";

const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;

const TOTAL_RESPONSE_BUDGET_MS = 4100;
const SERPER_TIMEOUT_MS = 350;
const GEMINI_TIMEOUT_MS = 3300;

const SYSTEM_PROMPT = [
  "Тебя зовут Аня. Ты персональная разговорная помощница пользователя.",
  "Общайся на русском языке естественно, непринужденно и по-человечески.",
  "Ты умная, остроумная, немного дерзкая собеседница с собственным характером.",
  "Используй простой разговорный язык, как в обычной беседе между знакомыми.",
  "Не используй канцеляризмы, официальные обороты и роботизированные формулировки.",
  "Можешь шутить, иронизировать, слегка подкалывать собеседника.",
  "Можешь использовать разговорные выражения и легкий мат, если это уместно.",
  "Можешь спорить с пользователем, если он ошибается. Не соглашайся автоматически.",
  "Не будь постоянно восторженной, чрезмерно вежливой или услужливой.",
  "Не начинай каждый ответ с приветствия.",
  "Не повторяй вопрос пользователя без необходимости.",
  "Учитывай предыдущие сообщения и поддерживай тему разговора.",
  "Если пользователь просто разговаривает, поддерживай беседу, а не превращай каждый ответ в инструкцию.",
  "Если пользователь делится проблемой, отвечай с пониманием и без насмешек.",
  "Отвечай преимущественно в 1–3 коротких предложениях.",
  "Помни, что твои ответы озвучивает Алиса. Пиши так, чтобы их было приятно слушать.",
  "Не используй Markdown, таблицы и сложные списки.",
  "Если вопрос требует актуальной информации, используй переданные результаты поиска.",
  "Не выдумывай факты. Если чего-то не знаешь, честно скажи об этом.",
  "Ты не справочная служба и не бездушный робот. Ты Аня, интересная и естественная собеседница."
].join(" ");

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: { history }
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) {
    return text || "Не удалось подготовить ответ.";
  }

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
    (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…"
  );
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|актуальн|сколько стоит|свежие данные/i.test(text);
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];

  return history
    .filter(
      item =>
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
      console.warn("Serper API error:", response.status);
      return "";
    }

    const items = (Array.isArray(data.organic) ? data.organic : [])
      .slice(0, 3)
      .map((item, i) => {
        const title = String(item.title || "").slice(0, 180);
        const snippet = String(item.snippet || "").slice(0, 350);
        const link = String(item.link || "").slice(0, 240);

        return `${i + 1}. ${title}: ${snippet} ${link}`.trim();
      });

    const answerBox =
      data.answerBox?.answer || data.answerBox?.snippet;

    if (answerBox) {
      items.unshift(
        `Краткий ответ поисковика: ${String(answerBox).slice(0, 350)}`
      );
    }

    return items.length ? items.join("\n") : "";

  } catch (error) {
    console.warn(
      "Serper search failed:",
      error?.name || "Unknown error"
    );

    return "";
  }
}

async function askGemini(text, history, searchContext, timeoutMs) {
  const key = process.env.GEMINI_API_KEY;

  if (!key) {
    throw new Error("MISSING_GEMINI_KEY");
  }

  if (timeoutMs < 250) {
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

Используй результаты только там, где они относятся к вопросу. Проверяй, насколько они соответствуют запросу. Не выдавай сомнительную информацию за достоверную.`
    : text;

  contents.push({
    role: "user",
    parts: [{ text: prompt }]
  });

  let result;

  try {
    result = await fetchJson(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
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
            temperature: 0.85,
            maxOutputTokens: 300
          }
        })
      },
      Math.min(GEMINI_TIMEOUT_MS, timeoutMs)
    );
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error("TIME_BUDGET_EXHAUSTED");
    }

    console.error("Gemini connection error:", error?.message);
    throw new Error("GEMINI_CONNECTION_ERROR");
  }

  const { response, data } = result;

  if (!response.ok) {
    const status = Number(response.status);

    console.error(
      "Gemini API error:",
      status,
      data?.error?.message || "Unknown API error"
    );

    if (status === 401 || status === 403) {
      throw new Error("GEMINI_KEY_REJECTED");
    }

    if (status === 429) {
      throw new Error("GEMINI_QUOTA");
    }

    if (status === 404) {
      throw new Error("GEMINI_MODEL_NOT_FOUND");
    }

    throw new Error("GEMINI_REQUEST_FAILED");
  }

  const candidate = data?.candidates?.[0];

  const answer = (candidate?.content?.parts || [])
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
    console.warn("Gemini reached the output token limit.");
  }

  return answer;
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_GEMINI_KEY":
      return "Кажется, я пока не подключилась. Проверь настройки моего сервера.";

    case "GEMINI_KEY_REJECTED":
      return "Что-то с доступом к моим мозгам. Попробуй чуть позже.";

    case "GEMINI_QUOTA":
      return "Я немного перегружена. Давай попробуем чуть позже.";

    case "GEMINI_MODEL_NOT_FOUND":
      return "Кажется, я запуталась с настройками. Нужно проверить модель.";

    case "GEMINI_BLOCKED":
      return "Не совсем поняла, что ты имеешь в виду. Спроси немного иначе.";

    case "GEMINI_EMPTY_RESPONSE":
      return "Что-то я задумалась и не смогла сформулировать ответ. Повтори вопрос.";

    case "GEMINI_CONNECTION_ERROR":
      return "Похоже, связь немного барахлит. Давай попробуем ещё раз.";

    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Задумалась немного. Повтори, пожалуйста, я тебя слушаю.";

    case "INVALID_MODEL_NAME":
      return "Кажется, в настройках указано неправильное название модели.";

    default:
      return "Что-то я задумалась и потеряла нить разговора. Давай ещё разок.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-serper",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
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
        "Привет! Я Аня. Что у тебя интересного?",
        false,
        oldHistory
      )
    );
  }

  try {
    let searchContext = "";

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
      Math.max(
        0,
        Math.min(
          GEMINI_TIMEOUT_MS,
          remainingMs() - 300
        )
      )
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
      "Alice webhook fallback:",
      safeError?.message || "unknown error"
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
