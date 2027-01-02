---

title: โพสต์ที่ไหน
summary: space ที่ Chat app โพสต์ หรือชื่อ secret ที่เก็บ URL ของ webhook
related: [channel.mode, channels]
---

**ในนามของ Chat app** ใส่ชื่อ space เช่น `spaces/AAAA` จากที่อยู่ของ space ใน Google Chat การทดสอบ Connection จะบอกว่าแอปอยู่ใน space นั้นหรือไม่

**ผ่าน incoming webhook** ใส่ **ชื่อ** เช่น `RELEASE_HOOK_URL` ไม่ใช่ URL เพราะใครมีที่อยู่ webhook ก็โพสต์เข้า space ได้ จึงเก็บเป็น secret ซึ่งจะไม่แสดงอีก

ที่อยู่ webhook เก็บด้วยชื่อนี้ได้ที่โปรเจกต์ในหน้า Secret หรือที่ secret ของ Connection ถ้ามีทั้งสองที่จะใช้ของโปรเจกต์ก่อน บันทึก Channel ก่อนตั้งที่อยู่ได้

ชื่อใช้ตัวพิมพ์ใหญ่ ตัวเลข และ `_` โดยขึ้นต้นด้วยตัวอักษร

**ห้ามใส่ URL** ถ้าใส่ URL token หรือ key จะบันทึกฉบับร่างไม่ได้ และค่านั้นจะไม่แสดงอีก ถ้าเคยบันทึกหรือส่งต่อไปแล้ว ให้เปลี่ยน webhook นั้นในแชตด้วย

**ตัวอย่าง:**

```
RELEASE_HOOK_URL
```
