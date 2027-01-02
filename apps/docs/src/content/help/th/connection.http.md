---

title: HTTP Connection
summary: บริการหนึ่งที่ Action ส่ง request ไปหา เก็บ base URL และ Secret ที่จะส่งไปด้วย
related: [action.executor, connection.secrets]
---

**Base URL** คือที่ที่ทุก Action ของ Connection นี้ส่ง request ไป หรือส่งไป path ที่ต่อท้าย ใช้ได้เฉพาะ https ที่พอร์ต 443 หรือ 8443 ถ้าบริการอยู่ในเครือข่ายภายใน ต้องอนุญาตด้วย `GRANT_EGRESS_ALLOW_PRIVATE` บนเซิร์ฟเวอร์ Grant ด้วย

Connection ไม่ส่งข้อมูลยืนยันตัวตนให้เอง เพิ่ม Secret ด้วยชื่อที่คุณตั้ง แล้วเขียน header หรือ authentication ที่ใช้ Secret นั้นในแต่ละ Action

ถ้าเปลี่ยน base URL ต้องพิมพ์ Secret ใหม่ทุกตัว เพราะ Secret ถูกส่งไปที่นั่น และค่าที่โปรเจกต์ต่าง ๆ เก็บไว้สำหรับ Connection นี้จะถูกลบ

ปุ่ม **ทดสอบ Connection** ดูแค่ว่ามีอะไรตอบที่ base URL หรือไม่ ไม่ได้ตรวจ Secret

Grant ถามบริการแบบนี้ไม่ได้ว่า Run จบอย่างไร ต้องกำหนดที่การตั้งค่าผลลัพธ์ของ Action

**ตัวอย่าง:** base URL `https://deploy.example.com/api` มี Secret `DEPLOY_TOKEN` และ Action ที่ใส่ header `Authorization` เป็น `Bearer {{ secrets.DEPLOY_TOKEN }}`
