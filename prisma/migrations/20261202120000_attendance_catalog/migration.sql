CREATE TABLE "AttendanceCatalog" (
    "company_id" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT false,
    "products" JSONB NOT NULL,
    "store" JSONB NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AttendanceCatalog_pkey" PRIMARY KEY ("company_id"),
    CONSTRAINT "AttendanceCatalog_company_id_fkey" FOREIGN KEY ("company_id")
        REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
