---

title: โพสต์ที่ไหน
summary: space ที่ Chat app โพสต์ หรือชื่อ secret ที่เก็บ URL ของ webhook
related: [channel.mode, channels]
---

**ในนามของ Chat app** ใส่ชื่อ space เช่น `spaces/AAAA` จากที่อยู่ของ space ใน Google Chat การทดสอบ Connection จะบอกว่าแอปอยู่ใน space นั้นหรือไม่

**ผ่าน incoming webhook** ใส่ **ชื่อ** ของ secret ใน Connection เช่น `RELEASE_HOOK_URL` ไม่ใช่ URL เพราะใครมี URL ของ webhook ก็โพสต์เข้า space ได้ จึงเก็บไว้กับ secret ของ Connection ซึ่งจะไม่แสดงอีก ต้องเพิ่ม URL ที่นั่นด้วยชื่อนี้ก่อน

ชื่อ secret ใช้ตัวพิมพ์ใหญ่ ตัวเลข และ `_` โดยขึ้นต้นด้วยตัวอักษร

**ตัวอย่าง:**

```
RELEASE_HOOK_URL
```
