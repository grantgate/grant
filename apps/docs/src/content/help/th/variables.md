---

title: Variable และ Secret
summary: ค่าที่ Action, Rule, Route และการ์ดใช้ร่วมกัน และชื่อของ Secret ที่อ่าน
related: [variable.key, secret.name]
---

Variable คือค่าที่เขียนครั้งเดียวแล้วอ่านได้หลายที่ เช่น ที่อยู่ร้านของคุณ แก้ที่นี่แล้ว Publish การ์ด Route Rule และ Run ใหม่จะอ่านค่าใหม่ ส่วน Run ที่เริ่มไปก่อนหน้านั้นยังส่งค่าเดิม

ในข้อความที่จะถูกเติมค่า เช่น สิ่งที่ Action ส่งหรือข้อความบนการ์ด ให้เขียนในวงเล็บปีกกาคู่ ส่วนในเงื่อนไขเขียนตรง ๆ

```
{{ project.vars.STORE_URL }}
project.vars.STORE_URL
```

Variable **ไม่ใช่ความลับ** ทุกคนในองค์กรอ่านได้ และทุกรุ่นเก็บค่าไว้ รหัสผ่าน Token หรือ key ให้ใช้ [Secret](secret.name)

โปรเจกต์หนึ่งมี Variable ได้ไม่เกิน 100 ตัว แต่ละตัวบอกว่ามีอะไรอ่าน จึงรู้ว่าการแก้จะกระทบอะไร

**ตัวอย่าง:** Variable `STORE_URL` ที่ลิงก์บนการ์ดของ Release และ body ของ request สำหรับ Deploy อ่าน
