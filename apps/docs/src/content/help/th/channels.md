---

title: Channel
summary: Channel คือที่ในแชตที่ Grant โพสต์การ์ดเรื่อง Release และ Run
related: [channel.mode, channel.target, channel.default]
---

Channel มี Connection ซึ่งใช้ให้ Grant เข้าแชตได้ และบอกว่าโพสต์ที่ไหน ตอนนี้มีแต่ Connection ของ Google Chat ที่โพสต์ได้ Channel ชนิดอื่นจะไม่มีใครได้รับ

Channel ได้ข่าวสามทาง

- มี Route ส่งเหตุการณ์ไปให้
- เป็น [Channel เริ่มต้น](channel.default) และไม่มี Route ใดรับเหตุการณ์นั้น
- [Action](action.notify) เพิ่มเข้าไปสำหรับ Run ของตัวเอง

ถ้าไม่มีทั้งสามทางจะไม่มีอะไรโพสต์ที่นั่น

Connection ที่จำกัดไว้ให้โปรเจกต์อื่นจะเลือกไม่ได้ และจะไม่มีการ์ดส่งผ่าน

**ตัวอย่าง:** Channel "Releases" ของทั้งทีมเป็นค่าเริ่มต้น และ Channel "On call" ที่ Action rollback แจ้งเพิ่ม
