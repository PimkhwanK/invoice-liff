/*
 * config.js — ค่าตั้งค่าของหน้า LIFF (ไฟล์เดียวที่ต้องแก้)
 *
 * LIFF_ID  ได้จาก LINE Developers → LINE Login channel → แท็บ LIFF (เช่น 1234567890-AbCdEfGh)
 * API_URL  Web app URL ของ Apps Script (ลงท้ายด้วย /exec) — ใช้ URL เดิมของ webhook
 *
 * LINE_OA_ID  Basic ID ของบัญชี LINE OA (ขึ้นต้นด้วย @) — ปุ่ม "กลับไปแชท LINE" ในเมนูหลักนอก LINE (รอบ 21) / ว่าง = ไม่มีปุ่ม
 *
 * ทุกค่าเป็นค่าสาธารณะ ใส่ในไฟล์นี้ได้
 * ห้ามใส่ Channel access token, Channel secret หรือ userId ในไฟล์ใด ๆ ของโฟลเดอร์นี้
 */
window.APP_CONFIG = {
  LIFF_ID: '2011752962-XEyAA1HD',
  API_URL: 'https://script.google.com/macros/s/AKfycbxY7jfg8K2ixWO2XNj4Q3FezsyrD4OBEkJK38za7uVl5bMJWqOYm5tDnGAhQBqzwC-9/exec',
  LINE_OA_ID: '@292eduun',
  // จุด B (ย้ายฐานข้อมูล): ที่อยู่ Edge Function "api" ของ Supabase เช่น https://<project-ref>.supabase.co/functions/v1/api
  // ว่าง = ไม่เทียบรายงานกับระบบใหม่ (ไม่มีคีย์ใด ๆ ในที่อยู่นี้ — ตรวจตัวตนด้วย idToken ของ LINE + รหัสเจ้าของที่ Supabase)
  SHADOW_API_URL: 'https://zqiuhdifenqnsltdkptx.supabase.co/functions/v1/api',
  // 2026-12-02 (เตรียมไว้ ปิดอยู่): หน้ารายงานอ่านจากระบบใหม่ก่อน — ว่าง = ปิดทั้งหมด (ไม่มีคำขอเพิ่ม)
  // เปิด = 'reads.json' แล้วเลือกรายงานที่จะเปิดในไฟล์ reads.json (true/false) — ปิดกลับทีละรายงานในไฟล์นั้นได้ทันที
  NEW_READS_URL: 'reads.json',
  // เฟส A (2026-12-15 เตรียมไว้ ปิดอยู่): โหมดเงาของการออกบิล — ที่อยู่ Edge Function "issue" เช่น https://<project-ref>.supabase.co/functions/v1/issue
  // ว่าง = ปิด (ไม่มีคำขอเพิ่ม) / เปิด = หน้าออกบิลส่งคำขอเดียวกันไปให้ระบบใหม่คำนวณเทียบ (ไม่บันทึกบิล ไม่รอผล)
  ISSUE_SHADOW_URL: 'https://zqiuhdifenqnsltdkptx.supabase.co/functions/v1/issue'
};
