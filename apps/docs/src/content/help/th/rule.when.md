---

title: เมื่อ
summary: เงื่อนไขของ Rule ซึ่งสร้างจากแถวหรือเขียนด้วย CEL
related: [rule.appliesTo, rule.then]
---

เงื่อนไขอ่าน Release, โปรเจกต์, Environment และเวลา `now` ได้ แต่อ่านไม่ได้ว่าใครกำลังดู กรอกอะไรใน Action หรือเคย deploy อะไรมาก่อน

```
release.version.patch == 0
has(release.fields.route) && release.fields.route == 'public'
environment.protected
release.tag.startsWith('hotfix-')
```

เงื่อนไขที่ตอบไม่ได้ เช่น Release ไม่มี field นั้น จะถือว่าไม่เป็นผลดีกับปุ่ม สิ่งที่ Rule เตือน กันไม่ให้กด หรือขออนุมัติยังคงมีผล ส่วนปุ่มที่จะซ่อนจะแสดงแต่กดไม่ได้ และจะไม่แนะนำอะไร

changes และ authors จะไม่มีค่าเมื่อการประกาศไม่ได้ส่งมา จึงควรตรวจ `release.changes != null` ก่อน และอ่านได้เฉพาะ 250 รายการล่าสุด ตัวอย่างจึงนับ Release ที่รายการถูกตัดด้วย

**ตัวอย่าง:** Release ที่มี database migration

```
release.changes != null && (release.changes.exists(c, c.message.contains('migration')) || release.changesTruncated)
```
