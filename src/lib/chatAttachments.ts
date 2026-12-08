import type { ChatImage, LLMProvider } from "../providers/types.js";
import { buildAttachmentContext, readConversationUpload } from "./conversationFiles.js";

type Attachment = {
  id: string;
  originalName: string;
  mimeType: string;
  storagePath: string;
  extractedText: string | null;
  visionSummary: string | null;
};

const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 9 * 1024 * 1024;

function supportsImages(provider: LLMProvider["name"], model: string) {
  switch (provider) {
    case "openai":
      return /^(gpt-4o(?:-mini)?|gpt-4\.1(?:-mini|-nano)?|gpt-5(?:\.\d+)?(?:-mini|-nano)?)(?:-\d{4}-\d{2}-\d{2})?$/.test(model);
    case "claude":
      return /^claude-(?:3-|(?:sonnet|haiku|opus)-4(?:-|$))/.test(model);
    case "deepseek":
      return ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"].includes(model);
    default:
      return false;
  }
}

function detectImageMime(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export async function prepareChatAttachments(
  attachments: Attachment[],
  conversationId: string,
  provider: LLMProvider["name"],
  model: string,
  onReadError: (id: string, error: unknown) => void
) {
  const images: ChatImage[] = [];
  const textFiles: Array<Pick<Attachment, "originalName" | "mimeType" | "extractedText">> = [];
  const usage: Array<{ id: string; mode: "image" | "text" | "unavailable" }> = [];
  const useImages = supportsImages(provider, model);
  let bytesRemaining = MAX_TOTAL_IMAGE_BYTES;

  for (const file of attachments) {
    if (useImages && bytesRemaining > 0 && ["image/jpeg", "image/png", "image/webp"].includes(file.mimeType)) {
      try {
        const bytes = await readConversationUpload(conversationId, file.storagePath, Math.min(bytesRemaining, MAX_IMAGE_BYTES));
        if (bytes && detectImageMime(bytes) === file.mimeType) {
          images.push({ mimeType: file.mimeType, base64: bytes.toString("base64") });
          bytesRemaining -= bytes.length;
          usage.push({ id: file.id, mode: "image" });
          continue;
        }
      } catch (error) {
        onReadError(file.id, error);
      }
    }

    const text = [
      file.extractedText?.trim(),
      file.visionSummary?.trim() ? `Vision summary:\n${file.visionSummary.trim()}` : null
    ].filter(Boolean).join("\n\n");
    if (text) textFiles.push({ originalName: file.originalName, mimeType: file.mimeType, extractedText: text });
    usage.push({ id: file.id, mode: text ? "text" : "unavailable" });
  }

  return {
    images,
    textContext: buildAttachmentContext(textFiles, { totalLimit: 16000, perFileLimit: 1400 }),
    usage
  };
}
