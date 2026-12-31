---

title: Connection
summary: สิ่งที่ Grant ใช้เข้าสู่บริการอื่น เป็นขององค์กร โปรเจกต์แค่เลือกใช้
related: [connection.github, connection.googleChat, connection.http]
---

Connection หนึ่งเก็บที่อยู่และ secret ของบริการหนึ่ง Action ระบุ Connection ที่จะรันผ่าน และ Channel ระบุ Connection ที่จะโพสต์ผ่าน

- [GitHub](connection.github) สั่งเริ่ม workflow
- [Google Chat](connection.googleChat) โพสต์การ์ด
- [HTTP](connection.http) ส่ง request ไปบริการของคุณเอง

มีแค่เจ้าของหรือผู้ดูแลองค์กรที่เพิ่ม แก้ ทดสอบ หรือลบได้ สมาชิกคนอื่นเห็นรายการและชื่อ secret แต่ไม่เห็นค่า

Grant ทดสอบ Connection ซ้ำทุก 15 นาที และทดสอบไม่นานหลังเพิ่มหรือแก้การตั้งค่าหรือ secret ถ้าตรวจไม่ผ่านจะเป็นแค่คำเตือน Grant ยังลองใช้ Connection นั้นอยู่

Connection ที่การตั้งค่าที่ Publish แล้วของโปรเจกต์ใช้อยู่จะลบไม่ได้ ส่วนฉบับร่างที่ใช้อยู่ไม่ได้กันการลบ

เจ้าของหรือผู้ดูแลองค์กรจำกัด Connection ได้ที่หน้าของมัน คือให้ใช้ได้เฉพาะโปรเจกต์ที่เลือก ให้ส่งเฉพาะไปยัง Environment แบบ Protected หรือทั้งสองอย่าง โปรเจกต์ที่สร้างภายหลังไม่อยู่ในรายการจนกว่าจะเพิ่ม ถ้า staging กับ production ต้องการข้อจำกัดต่างกันให้ใช้ Connection สองตัว

**ตัวอย่าง:** `GitHub (acme)` สำหรับ workflow ใน repository ขององค์กร ให้ Action ของหลายโปรเจกต์เลือกใช้
