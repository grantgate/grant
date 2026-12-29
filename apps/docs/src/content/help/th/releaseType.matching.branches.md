---

title: Branch
summary: รับ Release ของชนิดนี้จาก build ของ branch ที่ระบุเท่านั้น
related: [releaseType.matching.tagPattern, releaseType.detection.sources]
---

เขียนชื่อ branch บรรทัดละหนึ่งชื่อ ใช้ `*` และ `**` ได้เหมือนใน [รูปแบบ Tag](releaseType.matching.tagPattern)

Grant ตรวจ branch ก็ต่อเมื่อการประกาศบอกว่า build มาจาก branch ใด ถ้าไม่บอก ช่องนี้จะไม่กันอะไร ดังนั้นถ้า branch สำคัญให้ pipeline ส่ง `--ref refs/heads/<branch>` มาด้วย

ถ้าเว้นว่างจะรับทุก branch

**ตัวอย่าง:** ระบุ `main` กับ `release/*` แล้ว build ที่ประกาศด้วย `--ref refs/heads/release/2.1` จะรับ ส่วน build จาก `refs/heads/try-something` จะถูกปฏิเสธ
