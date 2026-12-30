---

title: เมื่อ
summary: เงื่อนไขของ Rule ซึ่งสร้างจากแถวหรือเขียนด้วย CEL
related: [rule.appliesTo, rule.then]
---

เงื่อนไขอ่าน Release, โปรเจกต์, Environment, เวลา `now` และอ่านได้ว่า Release ถูก deploy ไปที่ไหนแล้ว แต่อ่านไม่ได้ว่าใครกำลังดูหรือกรอกอะไรใน Action

```
release.version.patch == 0
has(release.fields.route) && release.fields.route == 'public'
environment.protected
release.tag.startsWith('hotfix-')
```

เงื่อนไขที่ตอบไม่ได้ เช่น Release ไม่มี field นั้น จะถือว่าไม่เป็นผลดีกับปุ่ม สิ่งที่ Rule เตือน กันไม่ให้กด หรือขออนุมัติยังคงมีผล ส่วนปุ่มที่จะซ่อนจะแสดงแต่กดไม่ได้ และจะไม่แนะนำอะไร

changes และ authors จะไม่มีค่าเมื่อการประกาศไม่ได้ส่งมา จึงควรตรวจ `release.changes != null` ก่อน และอ่านได้เฉพาะ 250 รายการล่าสุด ตัวอย่างจึงนับ Release ที่รายการถูกตัดด้วย

`release.deployments.staging.status` คือผลของ Release ใน Staging ส่วน `release.succeededEnvironments` คือรายการ Environment ที่สำเร็จแล้ว Run ของ Action ที่ไม่ได้ [Deploy ไปยัง Environment](action.availability) จะไม่นับ Run ของ build ก่อนหน้าก็ไม่นับ ถ้า Run ของ Action หนึ่งล้มเหลว ความสำเร็จของอีก Action ไม่ล้างผลนั้น ต้องรัน Action ที่ล้มเหลวอีกครั้ง

ถ้าไม่ให้ไป Production ก่อน Staging สำเร็จ ให้สร้าง Rule โดยเริ่มจาก **ยังไม่สำเร็จใน Staging** แล้วกันไม่ให้กดปุ่ม Rule กันเฉพาะ Action ที่ระบุไว้ ถ้าเพิ่ม Action ที่ Deploy ในภายหลัง ต้องเพิ่มเข้าไปใน Rule ด้วย

**ตัวอย่าง:** Release ที่มี database migration

```
release.changes != null && (release.changes.exists(c, c.message.contains('migration')) || release.changesTruncated)
```
