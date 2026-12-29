---

title: Secret
summary: โปรเจกต์ระบุแค่ชื่อ secret ส่วนค่าเก็บไว้ที่ Connection และจะไม่แสดงอีก
related: [variables, channel.target]
---

secret ถูกอ่านได้สองที่

- **header** และ **authentication** ของ HTTP request ที่ Action ส่ง เขียนเป็น `{{ secrets.NAME }}`
- ที่อยู่ของ [Channel แบบ webhook](channel.target) ซึ่งใส่แค่ชื่อ

เงื่อนไข การ์ด และค่าที่ Action ส่งแบบ mapping อ่าน secret ไม่ได้ ส่วน GitHub workflow ใช้ secret ที่เก็บใน GitHub

เจ้าของหรือผู้ดูแลองค์กรเป็นคนใส่ค่าใน Connection ที่ Action หรือ Channel ใช้ Grant อ่านค่าตอนส่ง และจะไม่แสดงอีก

รายการนี้แสดงทุกชื่อที่การตั้งค่าอ่าน และบอกว่า Connection ที่ถูกถามมีค่านั้นหรือไม่

**ตัวอย่าง:** header `Authorization` ค่า `Bearer {{ secrets.DEPLOY_TOKEN }}` และเพิ่ม `DEPLOY_TOKEN` ใน HTTP Connection ของ Action
