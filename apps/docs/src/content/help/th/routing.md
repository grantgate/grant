---

title: ใครได้รับข่าว
summary: Route ตัดสินว่า Channel ใดได้ข่าวของ Release หรือ Run ตามสิ่งที่เกิดขึ้น
related: [routing.when, routing.stop, routing.try, channel.default]
---

Route มี [เงื่อนไข](routing.when) ของเหตุการณ์และ Channel ที่จะส่งไป Route ถูกอ่านจากบนลงล่าง และ **ทุก** Route ที่ตรงจะส่งเหตุการณ์ไปยัง Channel ของตัวเอง จนถึง Route ที่ [หยุดการอ่าน](routing.stop) Channel ที่ถูกระบุสองครั้งได้การ์ดใบเดียว

[Channel เริ่มต้น](channel.default) ได้สิ่งที่ไม่มี Route รับ และ [Action](action.notify) เพิ่ม Channel สำหรับ Run ของตัวเองได้

Route ที่ตัดสินเงื่อนไขไม่ได้จะไม่ส่งอะไร และ Channel เริ่มต้นก็จะไม่ได้ด้วย

การ์ดของ Run ที่อัปเดตด้วยการแก้ข้อความที่โพสต์แล้ว จะถูกแก้ต่อไป ไม่ว่า Route ในตอนนั้นจะว่าอย่างไร

**ตัวอย่าง:** Run ที่จบแล้วทุกตัวส่งไป "Releases" และ Run ที่ล้มเหลวส่งไป "On call" ด้วย
