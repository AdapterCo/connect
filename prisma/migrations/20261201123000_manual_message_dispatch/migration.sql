CREATE TABLE "ManualMessageDispatch" (
    "id" TEXT NOT NULL,
    "chat_id" TEXT NOT NULL,
    CONSTRAINT "ManualMessageDispatch_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ManualMessageDispatch_chat_id_idx" ON "ManualMessageDispatch"("chat_id");

ALTER TABLE "ManualMessageDispatch" ADD CONSTRAINT "ManualMessageDispatch_chat_id_fkey"
    FOREIGN KEY ("chat_id") REFERENCES "Chat"("id") ON DELETE CASCADE ON UPDATE CASCADE;
