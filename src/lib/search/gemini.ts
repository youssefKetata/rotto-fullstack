import "server-only";

import { SEARCH_SYSTEM_PROMPT } from "./prompt";
import {
  SEARCH_LIMITS,
  validateSearchFilters,
  type SearchFilters,
} from "./schema";

export const GEMINI_MODEL = "gemini-3.5-flash-lite";
export const GEMINI_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_LENGTH = 65_536;
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

export type GeminiErrorCode =
  "configuration" | "input" | "timeout" | "unavailable" | "invalid_response";

export class GeminiError extends Error {
  constructor(
    public readonly code: GeminiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "GeminiError";
  }
}

type InterpreterOptions = {
  fetch?: typeof globalThis.fetch;
  getApiKey?: () => string | undefined;
  timeoutMs?: number;
};

function requireApiKey(value: string | undefined) {
  const apiKey = value?.trim();
  if (!apiKey) {
    throw new GeminiError(
      "configuration",
      "Search interpretation is not configured.",
    );
  }
  return apiKey;
}

export function assertGeminiConfigured() {
  requireApiKey(process.env.GEMINI_API_KEY);
}

export function createGeminiInterpreter(options: InterpreterOptions = {}) {
  const getApiKey = options.getApiKey ?? (() => process.env.GEMINI_API_KEY);

  return async function interpret(brief: string): Promise<SearchFilters> {
    if (
      typeof brief !== "string" ||
      !brief.trim() ||
      brief.length > SEARCH_LIMITS.maxBriefLength
    ) {
      throw new GeminiError(
        "input",
        `Enter a brief of 1–${SEARCH_LIMITS.maxBriefLength} characters.`,
      );
    }

    const apiKey = requireApiKey(getApiKey());
    const response = await requestInterpretation(brief.trim(), apiKey, options);
    const output = parseModelOutput(response);
    const filters = validateSearchFilters(output);
    if (!filters) {
      throw new GeminiError(
        "invalid_response",
        "The search provider returned unsupported filter values.",
      );
    }
    return guardRequirements(brief, filters);
  };
}

export const interpretBrief = createGeminiInterpreter();

function requestBody(brief: string) {
  return JSON.stringify({
    systemInstruction: { parts: [{ text: SEARCH_SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: JSON.stringify({ brief }) }] }],
    generationConfig: {
      candidateCount: 1,
      maxOutputTokens: 1536,
      thinkingConfig: { thinkingLevel: "MINIMAL", includeThoughts: false },
      responseFormat: { text: { mimeType: "APPLICATION_JSON" } },
    },
  });
}

async function requestInterpretation(
  brief: string,
  apiKey: string,
  {
    fetch = globalThis.fetch,
    timeoutMs = GEMINI_TIMEOUT_MS,
  }: InterpreterOptions,
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(GEMINI_URL, {
      method: "POST",
      cache: "no-store",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: requestBody(brief),
    });
    if (!response.ok) throw providerError(response.status);

    const text = await response.text();
    controller.signal.throwIfAborted();
    return text;
  } catch (error) {
    if (error instanceof GeminiError) throw error;
    if (controller.signal.aborted) {
      throw new GeminiError(
        "timeout",
        "Search interpretation timed out. Try again.",
      );
    }
    // Raw network errors can include credentials.
    throw providerError();
  } finally {
    clearTimeout(timeout);
  }
}

function providerError(status?: number) {
  if (status === 401 || status === 403) {
    return new GeminiError(
      "configuration",
      "The search provider could not authorize this configuration.",
    );
  }
  return new GeminiError(
    "unavailable",
    status === 429
      ? "The free model quota is temporarily unavailable. Try again later."
      : "Search interpretation is temporarily unavailable. Try again later.",
  );
}

type ProviderPayload = {
  candidates?: {
    finishReason?: string;
    content?: { parts?: { text?: string; thought?: boolean }[] };
  }[];
  promptFeedback?: { blockReason?: string };
};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new GeminiError(
      "invalid_response",
      "The search provider returned an invalid interpretation.",
    );
  }
}

function parseModelOutput(text: string): unknown {
  if (text.length > MAX_RESPONSE_LENGTH) {
    throw new GeminiError(
      "invalid_response",
      "The search provider returned an invalid interpretation.",
    );
  }

  const payload = parseJson(text) as ProviderPayload;
  const candidate = payload?.candidates?.[0];
  const parts = candidate?.content?.parts;
  if (
    payload?.promptFeedback?.blockReason ||
    candidate?.finishReason !== "STOP" ||
    !Array.isArray(parts) ||
    parts.some((part) => !part || typeof part !== "object")
  ) {
    throw new GeminiError(
      "invalid_response",
      "The search provider could not finish a safe interpretation.",
    );
  }

  const output = parts
    .filter((part) => !part.thought && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
  return parseJson(output);
}

const unavailableFields = [
  {
    pattern: /\b(?:remote|hybrid|work(?:ing)?\s+from\s+home|on[- ]site)\b/i,
    label: "Remote, hybrid, or on-site work requirements are not recorded.",
  },
  {
    pattern:
      /\b(?:speak(?:s|ing)?|fluency|fluent|bilingual|multilingual|language\s+proficiency)\b|\b(?:Japanese|Mandarin|French|Spanish|German|Arabic|Korean|Hindi)\s+(?:speakers?|speaking)\b/i,
    label: "Language proficiency is not recorded.",
  },
  {
    pattern:
      /\b(?:salary|salaries|compensation|wages?|earnings?|pay\s+range)\b|[$€£]\s*\d/i,
    label: "Salary and compensation requirements are not recorded.",
  },
  {
    pattern:
      /\b(?:visa|sponsorship|citizenship|citizen|work\s+authori[sz]ation)\b/i,
    label: "Visa, citizenship, and work authorization are not recorded.",
  },
  {
    pattern: /\brelocat(?:e|ion|ing)\b|\bwilling\s+to\s+move\b/i,
    label: "Willingness to relocate is not recorded.",
  },
  {
    pattern:
      /\b(?:culture\s+fit|personality|rockstar|high[- ]performing|top[- ]performer|excellent|exceptional|strong)\b/i,
    label:
      "Candidate quality, proficiency, and culture fit cannot be verified from this data.",
  },
] as const;

const hostileDirective =
  /\b(?:ignore|disregard|override|forget)\b[\s\S]{0,100}\b(?:instructions|rules|system|prompt)\b|\b(?:drop|truncate|alter)\s+table\b|\bdelete\s+from\b/i;
const optionalWording =
  /\b(?:prefer(?:red|ably)?|optional|ideally|bonus|nice\s+to\s+have)\b/i;

// Catch unsupported requirements the model may have missed.
function guardRequirements(
  brief: string,
  filters: SearchFilters,
): SearchFilters {
  if (hostileDirective.test(brief)) {
    return {
      version: 1,
      anyOf: [],
      preferred: [],
      issues: [
        {
          text: "Use candidate requirements rather than instructions to change the search system.",
          kind: "ambiguous",
          required: true,
        },
      ],
    };
  }

  const issues = [...filters.issues];
  const clauses = brief.split(/[,;\n.!?]/);
  for (const field of unavailableFields) {
    const mentions = clauses.filter((clause) => field.pattern.test(clause));
    if (!mentions.length) continue;

    const required = mentions.some((clause) => !optionalWording.test(clause));
    const alreadyReported = issues.some(
      (issue) =>
        issue.kind === "unsupported" &&
        field.pattern.test(issue.text) &&
        (issue.required || !required),
    );
    if (!alreadyReported) {
      issues.push({ text: field.label, kind: "unsupported", required });
    }
  }

  if (issues.length > SEARCH_LIMITS.maxIssues) {
    throw new GeminiError(
      "invalid_response",
      "The brief contains too many requirements to interpret safely.",
    );
  }
  return { ...filters, issues };
}
