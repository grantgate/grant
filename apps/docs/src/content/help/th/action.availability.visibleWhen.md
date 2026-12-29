---

title: แสดงเมื่อ
summary: เงื่อนไขที่ต้องเป็นจริงปุ่มจึงจะเปิดให้ เขียนด้วย CEL
related: [action.availability, actions]
---

เงื่อนไขอ่านข้อมูลของ Release และ Environment ได้ ถ้าเป็นเท็จจะไม่มีปุ่ม และคำขอรันแบบนั้นจะถูกปฏิเสธ

ค่าที่อ่านได้มีเช่น

```
release.tag
release.version.major
release.fields.route
environment.id
environment.frozen
```

ต่อเงื่อนไขด้วย `&&` (และ) กับ `||` (หรือ) และเปรียบเทียบด้วย `==` `!=` `<` `>=` กับ `in` ข้อความต้องอยู่ในเครื่องหมายคำพูด

ถ้าอยากกัน Action ไว้พร้อมบอกเหตุผล ให้เขียน Rule แทน เพราะปุ่มที่ถูกซ่อนไม่อธิบายอะไร

**ตัวอย่าง:** เฉพาะ Release ที่จะออกทาง public

```
has(release.fields.route) && release.fields.route == 'public'
```
