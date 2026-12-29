---

title: Release type
summary: Release type บอกว่า Tag ใดเป็น Release ของโปรเจกต์ มาถึง Grant ทางไหน และแต่ละ Release มีข้อมูลอะไร
related: [releaseType.matching.tagPattern, releaseType.detection.sources, releaseType.version.scheme, releaseType.fields, releaseType.lifecycle]
---

Grant รับ Tag เป็น Release ก็ต่อเมื่อมี Release type ที่รับ Tag นั้น Action จะเปิดให้ตาม Release type ส่วน Rule และการ์ดกำหนดให้ใช้กับบางชนิดได้

โปรเจกต์มีได้หลายชนิด เช่น Release ปกติกับ Hotfix ควรแยก [รูปแบบ Tag](releaseType.matching.tagPattern) ไม่ให้ซ้อนกัน เพราะ Tag ที่สองชนิดรับพร้อมกันจะถูกปฏิเสธเมื่อ CI ประกาศ

แต่ละชนิดกำหนดว่า Release [มาถึงทางไหน](releaseType.detection.sources) อ่าน [เวอร์ชัน](releaseType.version.scheme) อย่างไร Release [มีข้อมูลอะไร](releaseType.fields) และ [จะเป็นอย่างไรต่อ](releaseType.lifecycle)

**ตัวอย่าง:** ชนิด "Production" รับ Tag `v*.*.*` และชนิด "Hotfix" รับ Tag `hotfix-*.*.*` ดังนั้น `v1.4.2` เป็น Release ของ Production ส่วน `hotfix-1.4.3` เป็น Hotfix
