// Inference goes through Kilo's gateway (ai-gateway.kilo.ai) as provider `kilo`.
// Only OpenAI models can be served by a linked ChatGPT subscription (BYOK), so
// the public API exposes bare OpenAI IDs ("gpt-x") and maps them to "openai/gpt-x".
export const PROVIDER = "kilo"
export const toRuntimeModel = (model) => `openai/${model}`
export const fromRuntimeModel = (id) => id.replace(/^openai\//, "")
export const isByokFamily = (id) => typeof id === "string" && id.startsWith("openai/") && !/^openai\/gpt-oss/.test(id)
