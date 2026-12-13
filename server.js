// মনের বার্তা: পরামর্শ -> অ্যাডমিনের Gmail (কোনো নতুন প্যাকেজ লাগে না, Node 18+ এর fetch ব্যবহার)
//
// ১) https://resend.com এ ফ্রি অ্যাকাউন্ট খোলো (অ্যাডমিন Gmail দিয়েই: masudbd10k@gmail.com)
// ২) API Key নাও, সার্ভারের Environment Variable-এ দাও:
//      RESEND_API_KEY = re_xxxxxxxx
//      FEEDBACK_TO    = masudbd10k@gmail.com   (না দিলে এটাই ধরবে)
//    নিজের ডোমেইন যাচাই না করা পর্যন্ত Resend শুধু নিজের অ্যাকাউন্টের ইমেইলে পাঠাতে দেয়,
//    আর সেটাই এখানে দরকার।
//
// ৩) server.js-এ যেখানে অন্য /api/... রুটগুলো আছে, সেখানে এই রুট যোগ করো।
//    `user` হলো তোমার বিদ্যমান টোকেন-যাচাই থেকে পাওয়া ইউজার (uid, email, name),
//    `body` হলো JSON করা রিকোয়েস্ট বডি। বাকিটা তোমার সার্ভারের স্টাইল অনুযায়ী বসাও।

const lastSent = new Map(); // uid -> [timestamps]

function allowFeedback(uid) {
  const now = Date.now();
  const list = (lastSent.get(uid) || []).filter(t => now - t < 10 * 60 * 1000);
  if (list.length >= 3) return false; // ১০ মিনিটে সর্বোচ্চ ৩টি
  list.push(now);
  lastSent.set(uid, list);
  return true;
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function sendFeedbackMail(user, text) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { ok: false, status: 503 };
  const to = process.env.FEEDBACK_TO || 'masudbd10k@gmail.com';
  const name = user.name || '';
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'মনের বার্তা <onboarding@resend.dev>',
      to: [to],
      reply_to: user.email || undefined,
      subject: 'নতুন পরামর্শ: ' + (name || user.email || 'ইউজার'),
      html:
        '<p><b>প্রেরক:</b> ' + esc(name) + ' (' + esc(user.email || '') + ')</p>' +
        '<p style="white-space:pre-wrap">' + esc(text) + '</p>',
    }),
  });
  return { ok: r.ok, status: r.status };
}

// রুটের উদাহরণ: POST /api/feedback
// if (req.method === 'POST' && url.pathname === '/api/feedback') {
//   const user = await verifyUser(req);            // তোমার বিদ্যমান ফাংশন, না পেলে 401
//   if (!user) return send(res, 401, { error: 'login' });
//   const text = String(body.text || '').trim().slice(0, 1000);
//   if (text.length < 5) return send(res, 400, { error: 'short' });
//   if (!allowFeedback(user.uid)) return send(res, 429, { error: 'slow down' });
//   const r = await sendFeedbackMail(user, text);
//   return send(res, r.ok ? 200 : (r.status === 503 ? 503 : 502), { ok: r.ok });
// }

module.exports = { sendFeedbackMail, allowFeedback };
