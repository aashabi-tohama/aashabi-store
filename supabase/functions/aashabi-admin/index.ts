import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "https://aashabi-tohama.github.io",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

function parseModelJson(raw: string): Record<string, unknown> {
  let cleaned = raw.trim().replace(/^\\uFEFF/, "");
  cleaned = cleaned.replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}\s*$/i, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Gemini can occasionally return a truncated or imperfect JSON string.
  }
  const extractString = (key: string): string => {
    const match = cleaned.match(new RegExp('"' + key + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)', "s"));
    if (!match) return "";
    const captured = match[1];
    try { return JSON.parse('"' + captured + '"'); }
    catch {
      return captured.replace(/\\\\n/g, "\n").replace(/\\\\"/g, '"').replace(/\\\\\\\\/g, "\\").trim();
    }
  };
  const name = extractString("name");
  const description = extractString("description");
  if (description.length >= 35) {
    return {
      name,
      description: description.replace(/[\\s,;:]+$/, "").trim(),
      missing_information: [],
      content_notes: "تم استرداد النص من استجابة Gemini بعد تعذر تحليل JSON الأصلي."
    };
  }
  throw new Error("تعذر استخراج اسم ووصف صالحين من استجابة Gemini.");
}

async function generateWithGemini(
  apiKey: string,
  contents: Array<Record<string, unknown>>,
  generationConfig: Record<string, unknown>
): Promise<{ data: Record<string, unknown>; model: string }> {
  // One low-latency model call. Avoid serial model fallbacks and duplicate retries.
  const model = "gemini-3.8-flash";
  const startedAt = Date.now();
  let response: Response;
  let data: Record<string, unknown>;
  try {
    response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ contents, generationConfig }),
      signal: AbortSignal.timeout(45000)
    });
    data = await response.json().catch(() => ({})) as Record<string, unknown>;
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === "TimeoutError";
    console.error("Gemini request failed", { model, duration_ms: Date.now() - startedAt, timedOut });
    throw new Error(timedOut
      ? "تجاوز Gemini المهلة المحددة (45 ثانية). أعد المحاولة بعد قليل."
      : "تعذر الاتصال بخدمة Gemini: " + (error instanceof Error ? error.message : "خطأ اتصال"));
  }
  const durationMs = Date.now() - startedAt;
  if (!response.ok) {
    const apiError = (data.error || {}) as Record<string, unknown>;
    const message = String(apiError.message || "خطأ من مزود Gemini").slice(0, 300);
    console.error("Gemini API error", { model, status: response.status, duration_ms: durationMs, message });
    if (response.status === 401 || response.status === 403) {
      throw new Error("رفض Google مفتاح Gemini أو صلاحياته: " + message);
    }
    throw new Error("تعذر التوليد عبر Gemini (" + response.status + "): " + message);
  }
  const candidates = data.candidates as Array<Record<string, unknown>> | undefined;
  const first = candidates?.[0];
  const content = first?.content as Record<string, unknown> | undefined;
  const responseParts = content?.parts as Array<Record<string, unknown>> | undefined;
  const outputText = responseParts?.map(part => typeof part.text === "string" ? part.text : "").join("").trim();
  if (!outputText) {
    const feedback = data.promptFeedback as Record<string, unknown> | undefined;
    throw new Error("استجاب Gemini دون نص (finishReason=" + String(first?.finishReason || "NO_CANDIDATE_TEXT") +
      (feedback?.blockReason ? ", blockReason=" + String(feedback.blockReason) : "") + ").");
  }
  console.info("Gemini generation completed", { model, duration_ms: durationMs, output_chars: outputText.length });
  return { data, model };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const admin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  try {
    const form = await req.formData();
    const code = String(form.get("code") || "");
    const { data: valid, error: verifyError } = await admin.rpc("verify_aashabi_admin_code", { p_code: code });
    if (verifyError || valid !== true) return json({ error: "رمز الإدارة غير صحيح." }, 401);

    const action = String(form.get("action") || "");
    if (action === "verify") return json({ success: true });

    if (action === "test_gemini") {
      const apiKey = Deno.env.get("GEMINI_API_KEY") || Deno.env.get("GOOGLE_GEMINI_API_KEY") || Deno.env.get("GOOGLE_API_KEY");
      if (!apiKey) return json({ error: "مفتاح Gemini غير موجود في أسرار Supabase." }, 503);
      const generated = await generateWithGemini(apiKey, [{ role: "user", parts: [{ text: "Reply with exactly: GEMINI_OK" }] }], { maxOutputTokens: 128, temperature: 0.1 });
      const firstCandidate = (generated.data.candidates || [])[0];
      const candidateContent = firstCandidate && firstCandidate.content;
      const responseParts = candidateContent && candidateContent.parts;
      const reply = (responseParts || []).filter(part => typeof part.text === "string" && part.text.trim()).map(part => part.text.trim()).join(" ").trim();
      if (!reply) {
        const promptFeedback = generated.data.promptFeedback || {};
        return json({ error: "استجاب خادم Google دون نص قابل للعرض.", diagnostic: { model: generated.model, finishReason: firstCandidate && firstCandidate.finishReason || null, blockReason: promptFeedback.blockReason || null, candidateCount: Array.isArray(generated.data.candidates) ? generated.data.candidates.length : 0, responseKeys: Object.keys(generated.data) } }, 502);
      }
      return json({ ok: true, textModel: true, imageModel: false, videoModel: false, modelsChecked: 1, model: generated.model, reply });
    }

    if (action === "generate_ai_text") {
      const apiKey = Deno.env.get("GEMINI_API_KEY") || Deno.env.get("GOOGLE_GEMINI_API_KEY") || Deno.env.get("GOOGLE_API_KEY");
      if (!apiKey) return json({ error: "مفتاح Gemini غير مهيأ على الخادم." }, 503);
      const task = String(form.get("task") || "");
      const prompt = String(form.get("prompt") || "").trim().slice(0, 12000);
      if (!["script", "improve_post"].includes(task)) return json({ error: "نوع مهمة الذكاء الاصطناعي غير مدعوم." }, 400);
      if (prompt.length < 12) return json({ error: "أدخل نصاً أو بيانات كافية لإنشاء المحتوى." }, 400);
      const guardrails = task === "script"
        ? "أنت كاتب سيناريو إعلاني محترف. اكتب سيناريو عربياً أصلياً واضح المشاهد، دون تكرار، ولا تخترع أي مكونات أو مواصفات أو مزايا أو عروض أو ادعاءات صحية غير واردة في بيانات المنتج. أخرج السيناريو فقط."
        : "أنت محرر تسويقي عربي محترف. حسّن النص مع الحفاظ على جميع الحقائق والأسعار والأرقام كما هي. لا تخترع خصومات أو مزايا أو مكونات أو ادعاءات صحية. أخرج النص النهائي فقط.";
      const generated = await generateWithGemini(apiKey, [{ role: "user", parts: [{ text: guardrails + "\\n\\n" + prompt }] }], {
        maxOutputTokens: task === "script" ? 2600 : 1800,
        temperature: 0.35
      });
      const parts = generated.data?.candidates?.[0]?.content?.parts || [];
      const text = parts.map((part: Record<string, unknown>) => typeof part.text === "string" ? part.text : "").join("").trim();
      if (!text) return json({ error: "لم يُرجع Gemini نصاً صالحاً." }, 502);
      return json({ ok: true, text, model: generated.model });
    }

    if (action === "generate_product_info") {
      const apiKey = Deno.env.get("GEMINI_API_KEY") || Deno.env.get("GOOGLE_GEMINI_API_KEY") || Deno.env.get("GOOGLE_API_KEY");
      if (!apiKey) {
        return json({
          error: "خدمة Gemini غير مهيأة على الخادم. يلزم إضافة GEMINI_API_KEY في Supabase Secrets مرة واحدة."
        }, 503);
      }

      const mode = String(form.get("mode") || "create");
      if (!["create", "improve", "rewrite"].includes(mode)) return json({ error: "وضع إنشاء المحتوى غير صالح." }, 400);
      const productName = String(form.get("product_name") || "").trim().slice(0, 180);
      const category = String(form.get("category") || "").trim().slice(0, 120);
      const existingDescription = String(form.get("existing_description") || "").trim().slice(0, 5000);
      const image = form.get("image");
      if (!productName && !(image instanceof File)) return json({ error: "أدخل اسم المنتج أو أرفق صورة واضحة للعبوة." }, 400);
      if (mode !== "create" && !existingDescription) return json({ error: "أدخل وصفاً حالياً حتى يتم تحسينه أو إعادة صياغته." }, 400);

      const parts: Array<Record<string, unknown>> = [];
      const modeInstruction = mode === "create"
        ? "اكتب وصفاً تعريفياً أصلياً متكاملاً لهذا المنتج، لا وصفاً عاماً يصلح لأي منتج. استخرج التفاصيل الموثوقة من البيانات والصورة، ورتبها في صياغة واضحة ومقنعة."
        : mode === "improve"
          ? "حرر الوصف الحالي تحريراً مهنياً: عالج الركاكة والتكرار، وحسّن الدقة والترابط والتسلسل، مع الحفاظ على جميع الحقائق وعدم إضافة أي معلومة غير موجودة."
          : "أعد بناء الوصف من الصفر بأسلوب مختلف بوضوح عن النص الحالي، وغيّر ترتيب الأفكار وبنية الجمل والمفردات، مع الحفاظ الكامل على الحقائق وعدم إضافة معلومات.";
      const prompt = [
        "الدور: أنت كاتب ومحرر محتوى منتجات محترف لمتجر أعشابي AASHABI، التابع لشركة تهامة للصناعات الدوائية والمستلزمات الطبية.",
        "المطلوب: كتابة وصف عربي فصيح، دقيق، واضح، غني بالمعلومات المتاحة، ومخصص لهذا المنتج وحده.",
        "وضع العمل: " + (mode === "create" ? "إنشاء محتوى جديد" : mode === "improve" ? "تحسين الوصف الحالي" : "إعادة صياغة جذرية"),
        "اسم المنتج المدخل: " + (productName || "غير محدد؛ لا تخترع اسماً، واستخرج الاسم من الصورة فقط إذا كان مقروءاً بوضوح."),
        "القسم: " + (category || "غير محدد"),
        "النص/المعلومات الحالية: " + (existingDescription || "لا يوجد وصف نصي مقدم."),
        "الصورة المرفقة: " + (image instanceof File ? "مرفقة؛ افحص النصوص والتفاصيل الظاهرة فقط، ولا تفترض معلومات غير مقروءة." : "لا توجد صورة مرفقة."),
        "قواعد الدقة الإلزامية:",
        "1. استخدم فقط المعلومات التي يدعمها اسم المنتج والقسم والوصف المقدم والنص المقروء بوضوح في صورة العبوة.",
        "2. لا تخترع أو تستنتج مكونات أو تركيزات أو جرعات أو كمية العبوة أو بلد المنشأ أو شهادات أو تسجيلات أو مواصفات أو أسعاراً.",
        "3. لا تنسب إلى المنتج علاج مرض أو الوقاية منه أو ضمان نتيجة صحية. تجنب الأفعال والادعاءات العلاجية، ولا تستنتج فائدة طبية من اسم نبات أو منتج.",
        "4. لا تخلط معلومات منتجات أخرى، ولا تستخدم سياق الحلويات أو الكيك أو الأغذية الطازجة أو أي نشاط غير متعلق بهذا المنتج.",
        "5. إذا كانت المعلومات محدودة، اكتب وصفاً تعريفياً محايداً ومفيداً بالقدر الممكن، وأدرج البيانات الناقصة في missing_information بدلاً من التخمين.",
        "6. اجعل النص طبيعياً وغير نمطي؛ تجنب الحشو والشعارات والعبارات الجاهزة مثل الخيار الأمثل وصحتك تهمنا وجودة لا مثيل لها.",
        "7. في الإنشاء: اكتب عادةً 70 إلى 110 كلمات، بفقرة مترابطة تبدأ بتعريف المنتج وطبيعته ثم تذكر التفاصيل المدعومة وأهم ما يميزه دون مبالغة. لا تكرر اسم المنتج بلا داعٍ.",
        "8. في التحسين وإعادة الصياغة: لا تفرض طولاً ثابتاً؛ حافظ على المعلومات الجوهرية كلها، ولا تحذف تحذيراً أو قيداً أو تفصيلاً مهماً موجوداً في النص.",
        "9. لا تنشئ السعر ولا تعدله؛ السعر يدخله مسؤول المتجر يدوياً.",
        "10. أعد JSON صالحاً فقط بالمفاتيح name وdescription وmissing_information وcontent_notes. name اسم المنتج الموثوق أو فارغ، description النص النهائي، missing_information مصفوفة بالبيانات اللازمة لاستكمال وصف أدق، وcontent_notes ملاحظة تحريرية موجزة أو فارغة.",
        "11. لا تكتب Markdown أو مقدمة أو خاتمة خارج JSON."
      ].join("\n");

      parts.push({ text: prompt });
      if (image instanceof File && image.size > 0) {
        const allowed = ["image/jpeg", "image/png", "image/webp", "image/avif"];
        if (!allowed.includes(image.type)) return json({ error: "صيغة صورة المنتج غير مدعومة. استخدم JPG أو PNG أو WEBP أو AVIF." }, 415);
        if (image.size > 8 * 1024 * 1024) return json({ error: "صورة المنتج أكبر من 8 ميجابايت." }, 413);
        parts.push({
          inline_data: {
            mime_type: image.type,
            data: bytesToBase64(new Uint8Array(await image.arrayBuffer()))
          }
        });
      }

      const generatedResponse = await generateWithGemini(apiKey, [{ role: "user", parts }], {
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            name: { type: "STRING" },
            description: { type: "STRING" },
            missing_information: { type: "ARRAY", items: { type: "STRING" } },
            content_notes: { type: "STRING" }
          },
          required: ["name", "description", "missing_information", "content_notes"],
          propertyOrdering: ["name", "description", "missing_information", "content_notes"]
        },
        maxOutputTokens: 2200,
        temperature: 0.25
      });
      const result = generatedResponse.data;
      const model = generatedResponse.model;

      const raw = result?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || "").join("").trim();
      if (!raw) return json({ error: "لم يُرجع Gemini محتوى. جرّب مرة أخرى أو تحقق من صورة المنتج." }, 502);
      let generated: Record<string, unknown>;
      try { generated = parseModelJson(raw); }
      catch (parseError) {
        console.error("Gemini product JSON parse failure", {
          model,
          parseError: parseError instanceof Error ? parseError.message : String(parseError),
          responsePreview: raw.slice(0, 700)
        });
        return json({ error: "وصل رد Gemini لكن تعذر تحليل بنيته. أُسجل سبب الخطأ للمراجعة؛ أعد المحاولة.", diagnostic: { model, responseLength: raw.length, startsWith: raw.slice(0, 80) } }, 502);
      }

      const name = typeof generated.name === "string" ? generated.name.trim().slice(0, 180) : "";
      const description = typeof generated.description === "string" ? generated.description.trim().slice(0, 2500) : "";
      if (!description) return json({ error: "الوصف الناتج فارغ؛ لم يتم تعديل الحقول." }, 502);
      return json({
        ok: true,
        name,
        description,
        missing_information: Array.isArray(generated.missing_information) ? generated.missing_information.filter((x) => typeof x === "string").slice(0, 8) : [],
        content_notes: typeof generated.content_notes === "string" ? generated.content_notes.slice(0, 500) : "",
        model
      });
    }

    if (action === "change_code") {
      const newCode = String(form.get("new_code") || "");
      if (newCode.length < 8 || newCode.length > 128) return json({ error: "رمز الإدارة الجديد يجب أن يتكون من 8 أحرف على الأقل." }, 400);
      const { error } = await admin.rpc("update_aashabi_admin_code", { p_new_code: newCode });
      if (error) return json({ error: error.message }, 400);
      return json({ success: true, message: "تم تحديث رمز الإدارة في قاعدة البيانات." });
    }

    if (action === "upload_image") {
      const file = form.get("file");
      const folder = String(form.get("folder") || "images/branding").split("/").filter(Boolean).join("/");
      if (!(file instanceof File) || !file.type.startsWith("image/")) return json({ error: "الملف ليس صورة صالحة." }, 400);
      if (file.size > 10 * 1024 * 1024) return json({ error: "حجم الصورة يتجاوز 10 ميجابايت." }, 413);
      const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"];
      if (!allowed.includes(file.type)) return json({ error: "صيغة الصورة غير مدعومة." }, 415);
      const ext = file.type.split("/")[1].replace("jpeg", "jpg");
      const path = folder + "/" + crypto.randomUUID() + "." + ext;
      const { error } = await admin.storage.from("aashabi-media").upload(path, new Uint8Array(await file.arrayBuffer()), { contentType: file.type, cacheControl: "31536000", upsert: false });
      if (error) return json({ error: error.message }, 500);
      return json({ url: admin.storage.from("aashabi-media").getPublicUrl(path).data.publicUrl, path });
    }

    if (action === "upload_media") {
      const file = form.get("file");
      if (!(file instanceof File)) return json({ error: "لم يتم اختيار ملف صالح." }, 400);
      const allowedImages = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"];
      const allowedVideos = ["video/mp4", "video/webm"];
      const isImage = allowedImages.includes(file.type), isVideo = allowedVideos.includes(file.type);
      if (!isImage && !isVideo) return json({ error: "الصيغ المدعومة: JPG, PNG, WEBP, GIF, AVIF, MP4, WEBM." }, 415);
      const maxBytes = isVideo ? 40 * 1024 * 1024 : 10 * 1024 * 1024;
      if (file.size > maxBytes) return json({ error: isVideo ? "حجم الفيديو يتجاوز 40 ميجابايت." : "حجم الصورة يتجاوز 10 ميجابايت." }, 413);
      const folder = isVideo ? "videos/branding" : "images/branding";
      const extByType: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif", "video/mp4": "mp4", "video/webm": "webm" };
      const path = folder + "/" + crypto.randomUUID() + "." + extByType[file.type];
      const { error } = await admin.storage.from("aashabi-media").upload(path, new Uint8Array(await file.arrayBuffer()), { contentType: file.type, cacheControl: "31536000", upsert: false });
      if (error) return json({ error: error.message }, 500);
      return json({ url: admin.storage.from("aashabi-media").getPublicUrl(path).data.publicUrl, path, media_type: isVideo ? "video" : "image" });
    }

    if (action === "create_reel_upload") {
      const contentType = String(form.get("content_type") || "");
      const fileSize = Number(form.get("file_size") || 0);
      const extensions: Record<string, string> = { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" };
      if (!extensions[contentType]) return json({ error: "الصيغ المدعومة هي MP4 وWEBM وMOV." }, 415);
      if (!Number.isFinite(fileSize) || fileSize <= 0 || fileSize > 50 * 1024 * 1024) return json({ error: "حجم الفيديو يجب ألا يتجاوز 50 ميجابايت." }, 413);
      const path = "videos/reels/" + crypto.randomUUID() + "." + extensions[contentType];
      const { data, error } = await admin.storage.from("aashabi-media").createSignedUploadUrl(path, { upsert: false });
      if (error || !data?.token) return json({ error: "تعذر تجهيز رابط رفع آمن: " + (error?.message || "لم يصل رمز الرفع") }, 500);
      return json({ ok: true, path, token: data.token, bucket: "aashabi-media" });
    }

    if (action === "save_reel") {
      let reel: Record<string, unknown>;
      try { reel = JSON.parse(String(form.get("reel") || "{}")); } catch { return json({ error: "بيانات الفيديو غير صالحة." }, 400); }
      const id = String(reel.id || ""), title = String(reel.title || "").trim();
      const badge = String(reel.badge || "من أعشابي").trim();
      const description = String(reel.desc || reel.description || "").trim();
      const videoUrl = String(reel.videoUrl || "").trim();
      const productId = String(reel.productId || ""), videoPath = String(reel.videoPath || "");
      if (!id || !title || !videoUrl || !/^https:\/\//i.test(videoUrl)) return json({ error: "يلزم عنوان الفيديو ورابط فيديو HTTPS صالح." }, 400);
      if (videoPath && !videoPath.startsWith("videos/reels/")) return json({ error: "مسار ملف الفيديو غير تابع لمساحة أعشابي." }, 400);
      const { error } = await admin.from("aashabi_reels").upsert({
        id, title, badge, description, video_url: videoUrl, product_id: productId || null,
        video_path: videoPath || null, sort_order: Date.now(), is_active: true, updated_at: new Date().toISOString()
      }, { onConflict: "id" });
      if (error) return json({ error: "تعذر حفظ الفيديو في قاعدة بيانات أعشابي: " + error.message }, 500);
      return json({ ok: true, id });
    }

    if (action === "delete_reel") {
      const id = String(form.get("id") || ""), videoPath = String(form.get("video_path") || "");
      if (!id) return json({ error: "معرف الفيديو غير موجود." }, 400);
      const { error } = await admin.from("aashabi_reels").delete().eq("id", id);
      if (error) return json({ error: "تعذر حذف بيانات الفيديو: " + error.message }, 500);
      if (videoPath.startsWith("videos/reels/")) {
        const { error: storageError } = await admin.storage.from("aashabi-media").remove([videoPath]);
        if (storageError) console.warn("Aashabi reel storage cleanup failed", storageError.message);
      }
      return json({ ok: true });
    }

    if (action === "generate_reel_copy") {
      const apiKey = Deno.env.get("GEMINI_API_KEY") || Deno.env.get("GOOGLE_GEMINI_API_KEY") || Deno.env.get("GOOGLE_API_KEY");
      if (!apiKey) return json({ error: "مفتاح Gemini غير مهيأ على الخادم." }, 503);
      const productName = String(form.get("product_name") || "").trim();
      const productDescription = String(form.get("product_description") || "").trim();
      const ingredients = String(form.get("ingredients") || "").trim();
      const category = String(form.get("category") || "").trim();
      if (!productName) return json({ error: "اختر منتجاً من كتالوج أعشابي أولاً." }, 400);
      const prompt = [
        "أنت محرر محتوى فيديو لمتجر أعشابي، متجر منتجات عشبية ومكملات غذائية تابع لتهامة للصناعات الدوائية والمستلزمات الطبية.",
        "اكتب بيانات بطاقة فيديو قصيرة ومحددة للمنتج التالي فقط، بالعربية الفصحى المهنية.",
        "اسم المنتج: " + productName,
        "القسم: " + (category || "غير محدد"),
        "الوصف المعتمد: " + (productDescription || "غير متوفر"),
        "المكونات المعلنة: " + (ingredients || "غير متوفرة"),
        "لا تستخدم أي سياق للحلويات أو الكيك أو المناسبات أو الضيافة أو الطعام الطازج أو التوصيل الخاص بحفلات.",
        "لا تخترع مكونات أو تركيزات أو فوائد علاجية أو جرعات أو شهادات. لا تدّع علاج مرض أو الوقاية منه.",
        "اجعل العنوان تعريفياً بالمنتج، والشارة قصيرة مثل (منتج أعشابي) أو (تعريف بالمنتج)، والوصف موجزاً يذكر فقط المعلومات المدعومة.",
        "أعد JSON فقط بالمفاتيح name وbadge وdescription. اجعل description من 25 إلى 45 كلمة. إذا كانت المعلومات محدودة فليكن الوصف تعريفياً محايداً."
      ].join("\n");
      const generated = await generateWithGemini(apiKey, [{ role: "user", parts: [{ text: prompt }] }], {
        responseMimeType: "application/json",
        responseSchema: { type: "OBJECT", properties: { name: { type: "STRING" }, badge: { type: "STRING" }, description: { type: "STRING" } }, required: ["name", "badge", "description"], propertyOrdering: ["name", "badge", "description"] },
        maxOutputTokens: 450, temperature: 0.3
      });
      const parts = ((generated.data.candidates || [])[0]?.content?.parts || []);
      const raw = parts.map((part: Record<string, unknown>) => typeof part.text === "string" ? part.text : "").join("").trim();
      let copy: Record<string, unknown>;
      try { copy = JSON.parse(raw); } catch { return json({ error: "وصل رد Gemini لكن تعذر قراءة بيانات الفيديو. أعد المحاولة." }, 502); }
      const name = String(copy.name || "").trim(), badge = String(copy.badge || "تعريف بالمنتج").trim(), description = String(copy.description || "").trim();
      if (!name || description.length < 20) return json({ error: "رد Gemini لا يحتوي على بيانات فيديو كافية." }, 502);
      return json({ ok: true, model: generated.model, title: name, badge, description });
    }

    if (action === "save_identity") {
      const raw = form.get("settings");
      if (typeof raw !== "string") return json({ error: "بيانات الهوية غير موجودة." }, 400);
      let settings: unknown;
      try { settings = JSON.parse(raw); } catch { return json({ error: "تنسيق إعدادات الهوية غير صالح." }, 400); }
      const { data: currentRow, error: currentError } = await admin.from("storefront_settings").select("settings").eq("id", "main").maybeSingle();
      if (currentError) return json({ error: "تعذر قراءة الإعداد السابق: " + currentError.message }, 500);
      const current = currentRow?.settings && typeof currentRow.settings === "object" ? { ...(currentRow.settings as Record<string, unknown>) } : null;
      if (current) delete current.previousSettings;
      const nextSettings = { ...(settings as Record<string, unknown>), ...(current ? { previousSettings: current } : {}) };
      const savedAt = new Date().toISOString();
      const { data: updated, error: updateError } = await admin.from("storefront_settings").update({ settings: nextSettings, updated_by: null, updated_at: savedAt }).eq("id", "main").select("id").maybeSingle();
      if (updateError) return json({ error: "تعذر تحديث إعدادات الهوية: " + updateError.message }, 500);
      if (!updated) {
        const { error: insertError } = await admin.from("storefront_settings").insert({ id: "main", settings: nextSettings, updated_by: null, updated_at: savedAt });
        if (insertError) return json({ error: "تعذر إنشاء إعدادات الهوية: " + insertError.message }, 500);
      }
      const { data: confirmed, error: readError } = await admin.from("storefront_settings").select("id,updated_at").eq("id", "main").single();
      if (readError || !confirmed) return json({ error: "لم يتم تأكيد حفظ إعدادات الهوية." }, 500);
      return json({ success: true, saved_at: confirmed.updated_at });
    }

    if (action === "undo_identity") {
      const { data: row, error: readError } = await admin.from("storefront_settings").select("settings").eq("id", "main").maybeSingle();
      if (readError) return json({ error: "تعذر قراءة إعدادات الهوية: " + readError.message }, 500);
      const current = row?.settings && typeof row.settings === "object" ? { ...(row.settings as Record<string, unknown>) } : null;
      const previous = current?.previousSettings;
      if (!current || !previous || typeof previous !== "object" || Array.isArray(previous)) return json({ error: "لا يوجد إعداد سابق محفوظ للتراجع إليه." }, 409);
      const restored = { ...(previous as Record<string, unknown>), previousSettings: (() => { const snapshot = { ...current }; delete snapshot.previousSettings; return snapshot; })() };
      const savedAt = new Date().toISOString();
      const { error: updateError } = await admin.from("storefront_settings").update({ settings: restored, updated_by: null, updated_at: savedAt }).eq("id", "main");
      if (updateError) return json({ error: "تعذر استعادة الإعداد السابق: " + updateError.message }, 500);
      return json({ success: true, settings: restored, saved_at: savedAt });
    }

    if (action === "get_consultations") {
      const { data, error } = await admin.from("medical_consultations").select("*").order("created_at", { ascending: false }).limit(50);
      if (error) return json({ error: error.message }, 500);
      return json({ data: data || [] });
    }
    return json({ error: "إجراء غير معروف." }, 400);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "خطأ غير معروف." }, 500);
  }
});