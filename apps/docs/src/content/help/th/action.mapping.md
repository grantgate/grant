---

title: ส่งอะไรไป
summary: ค่าที่ Grant ส่งให้สิ่งที่รัน คือ input ของ workflow หรือ body ของ request
related: [action.inputs, action.executor, action.executor.config.includeGrantContext]
---

แต่ละแถวคือชื่อกับค่า ในค่าใส่ข้อความในวงเล็บปีกกาคู่ได้ ซึ่งจะถูกแทนด้วยค่าจริงของ Run

```
{{ release.tag }}
{{ release.fields.image }}
{{ environment.id }}
{{ inputs.replicas }}
{{ actor.email }}
```

GitHub workflow รับเฉพาะ input ที่ประกาศไว้ รวม `grant_context` แล้วไม่เกิน 25 ตัว และห้ามมีสองชื่อที่กลายเป็น environment variable ตัวเดียวกัน

ห้ามใส่ค่าลับตรงนี้ Action แบบ HTTP ส่งค่าลับใน header หรือ auth ส่วน workflow ใช้ค่าลับของ GitHub เอง

**ตัวอย่าง:** ชื่อ `release_tag` ค่า `{{ release.tag }}`
