---

title: Secret
summary: โปรเจกต์ระบุชื่อ secret ส่วนค่าเก็บไว้ที่โปรเจกต์หรือที่ Connection และจะไม่แสดงอีก
related: [variables, channel.target]
---

secret ถูกอ่านได้สองที่

- **header** และ **authentication** ของ HTTP request ที่ Action ส่ง เขียนเป็น `{{ secrets.NAME }}`
- ที่อยู่ของ [Channel แบบ webhook](channel.target) ซึ่งใส่แค่ชื่อ

เงื่อนไข การ์ด และค่าที่ Action ส่งแบบ mapping อ่าน secret ไม่ได้ ส่วน GitHub workflow ใช้ secret ที่เก็บใน GitHub

สำหรับ HTTP request โปรเจกต์นี้เก็บค่าของตัวเองได้สำหรับ Connection ที่ request ส่งผ่าน ด้วย **ตั้งค่า** ในรายการนี้ ถ้าไม่มี Run จะใช้ secret ที่ Connection เก็บไว้ ซึ่งเจ้าของหรือผู้ดูแลองค์กรเป็นคนตั้ง ส่วน Channel แบบ webhook อ่านจาก Connection เท่านั้น

ผู้ดูแลโปรเจกต์และ `builder` ตั้งค่าของโปรเจกต์ได้ เจ้าของและผู้ดูแลองค์กรก็ตั้งได้ ชื่อที่ไปถึง Environment แบบ Protected ได้ ต้องเป็นผู้ดูแลโปรเจกต์และยืนยันด้วย passkey Grant อ่านค่าตอนส่ง และจะไม่แสดงอีก

**ตัวอย่าง:** header `Authorization` ค่า `Bearer {{ secrets.DEPLOY_TOKEN }}` และตั้ง `DEPLOY_TOKEN` ในรายการนี้สำหรับ HTTP Connection ของ Action
