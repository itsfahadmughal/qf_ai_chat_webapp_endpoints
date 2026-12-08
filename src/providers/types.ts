export type ChatImage = { mimeType: string; base64: string };

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: ChatImage[];
};

export interface LLMProvider {
  name: "openai" | "deepseek" | "perplexity" | "claude";
  chat(opts: {
    model: string;
    messages: ChatMessage[];
    apiKey?: string;
    baseURL?: string;
  }): Promise<{ content: string; usage?: any }>;
}
