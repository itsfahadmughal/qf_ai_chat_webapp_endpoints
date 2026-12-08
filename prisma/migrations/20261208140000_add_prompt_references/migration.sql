CREATE TABLE "public"."PromptReference" (
    "promptId" TEXT NOT NULL,
    "referencedPromptId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "PromptReference_pkey" PRIMARY KEY ("promptId", "referencedPromptId"),
    CONSTRAINT "PromptReference_no_self_reference" CHECK ("promptId" <> "referencedPromptId")
);

CREATE INDEX "PromptReference_referencedPromptId_idx" ON "public"."PromptReference"("referencedPromptId");

ALTER TABLE "public"."PromptReference" ADD CONSTRAINT "PromptReference_promptId_fkey"
    FOREIGN KEY ("promptId") REFERENCES "public"."Prompt"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "public"."PromptReference" ADD CONSTRAINT "PromptReference_referencedPromptId_fkey"
    FOREIGN KEY ("referencedPromptId") REFERENCES "public"."Prompt"("id") ON DELETE CASCADE ON UPDATE CASCADE;
