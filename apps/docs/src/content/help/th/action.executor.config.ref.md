---

title: Branch ของ workflow
summary: branch ที่ GitHub ใช้ไฟล์ workflow ใน Run
related: [action.mapping, action.executor]
---

GitHub รันไฟล์ตามที่อยู่บน branch นี้ Tag ของ Release ไม่ใช่ branch ให้ส่ง Tag เป็น input ของ workflow ใน [สิ่งที่ส่งไป](action.mapping)

การระบุ branch ทำให้ยัง deploy Tag เก่าได้แม้ workflow จะเปลี่ยนไปแล้ว

ถ้าเว้นว่างจะใช้ default branch ที่เขียนไว้ใน source ของโปรเจกต์สำหรับ repository นั้น ถ้าไม่มีใช้ของ repository เอง

**ตัวอย่าง:** `main`
