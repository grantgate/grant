---

title: อย่างอื่นส่งไปที่
summary: Channel ที่ได้เหตุการณ์ซึ่งไม่มี Route ใดรับ
related: [channels, routing]
---

ได้ข่าวของ Release และ Run ที่ไม่มี Route ใดตรง

ถ้ามี Route ตรง หรือมีเงื่อนไขของ Route ที่ตัดสินไม่ได้ Channel นี้จะไม่ได้อะไร ส่วน Channel ที่ Action แจ้งจะได้ไม่ว่ากรณีใด

ถ้าไม่มี Channel เริ่มต้น ข่าวที่ไม่มี Route รับจะไปเฉพาะ Channel ที่ Action แจ้ง

**ตัวอย่าง:** โปรเจกต์ที่มี Channel เดียวไม่ต้องมี Route แค่ตั้ง Channel นั้นเป็นค่าเริ่มต้น
