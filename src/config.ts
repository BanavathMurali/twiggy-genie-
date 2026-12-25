import { existsSync } from "node:fs";
if (existsSync(".env")) process.loadEnvFile(".env");

const num = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return process.env[name] && Number.isFinite(n) ? n : fallback;
};

export const config = {
  port: num("PORT", 3000),
  databaseUrl: process.env.DATABASE_URL || "",
  dataDir: process.env.PGLITE_DIR || ".data/pg",
  production: process.env.NODE_ENV === "production",
  confirmationTtlMs: num("CONFIRMATION_TTL_SECONDS", 300) * 1000,
  reconfirmAbove: 2000,
  minutesPerKm: 3,
  simTotalSeconds: num("SIM_TOTAL_SECONDS", 120),
  llm: {
    baseUrl: (process.env.LLM_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, ""),
    apiKey: process.env.LLM_API_KEY || "",
    model: process.env.LLM_MODEL || "",
    priceIn: num("LLM_PRICE_IN", 0),
    priceOut: num("LLM_PRICE_OUT", 0),
  },
};
export const llmEnabled = () => Boolean(config.llm.apiKey && config.llm.model);
