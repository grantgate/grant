-- Milliseconds, as a JavaScript Date and a page position of the release list hold them (09 D-09.29). Every
-- release so far was written from a Date, so no value changes.
ALTER TABLE "release" ALTER COLUMN "created_at" SET DATA TYPE timestamp(3) with time zone USING "created_at"::timestamp(3) with time zone;
