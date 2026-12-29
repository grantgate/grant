---

title: ขอบเขตที่ Rule ใช้
summary: Release type และ Environment ที่ Rule ดู ก่อนจะถามเงื่อนไข
related: [rule.when, rules]
---

ถ้าไม่เลือก Release type เลย Rule จะดูทุกชนิด ถ้าไม่เลือก Environment เลย จะดูทุก Environment รวมถึง Run ที่ไม่มี Environment

เมื่อเลือก Environment ไว้ Rule จะไม่ใช้กับ Action ที่รันโดยไม่มี Environment

เงื่อนไขที่อ่าน `environment` จะตอบไม่ได้เมื่อไม่มี Environment และจะ [ถือว่าไม่เป็นผลดีกับปุ่ม](rule.when) เลือก Environment เพื่อไม่ให้ Rule ไปถึงกรณีนั้น

**ตัวอย่าง:** เลือก Release type Production และ Environment Production สำหรับ Rule ที่ไม่เกี่ยวกับ staging
