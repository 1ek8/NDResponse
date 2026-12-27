import type { SupportedLanguage } from '../config/brands.js';
import type { TmsReasonCode, TmsSlot } from '../tms/types.js';

export type TemplateKey =
  | 'stop_confirm'
  | 'no_promise'
  | 'abuse_closure'
  | 'handoff'
  | 'write_failed_handoff'
  | 'redirect'
  | 'reminder'
  | 'ask_pincode'
  | 'pincode_unserved'
  | 'pincode_transient'
  | 'invalid_date'
  | 'ambiguous_date'
  | 'invalid_slot'
  | 'already_opted_out'
  | 'need_confirm'
  | 'thanks';

const TEMPLATES: Record<SupportedLanguage, Record<TemplateKey, string>> = {
  en: {
    stop_confirm: "You're opted out. We won't message you again.",
    no_promise: "I can't offer refunds, discounts, free delivery, or cashback. I can help with a new delivery attempt or a return instead.",
    abuse_closure: "I'll end this chat here. The delivery desk can follow up with you if you still need help.",
    handoff: "I've shared this with the delivery desk. They will follow up with you.",
    write_failed_handoff: "I've shared this with the delivery desk. They will follow up. Your delivery details have not been changed yet.",
    redirect: "I can only help with your delivery for this parcel. Would you like to reschedule, correct the address, or choose another delivery option?",
    reminder: "Just a reminder: please reply so we can help fix your delivery.",
    ask_pincode: "Please share the correct 6-digit pincode for the delivery address.",
    pincode_unserved: "We can't deliver to that pincode. Please share a serviceable pincode or a different address.",
    pincode_transient: "I couldn't verify that pincode right now. Please wait a moment and try again, or I can connect you to the delivery desk.",
    invalid_date: "Please choose a delivery date from today up to 3 days ahead, and not a Sunday.",
    ambiguous_date: "Just to confirm, which date do you mean? Please share the day and date you want.",
    invalid_slot: "Please choose a delivery time: morning, afternoon, or evening.",
    already_opted_out: "You're already opted out. We won't message you again.",
    need_confirm: "Please reply yes to confirm the summary, or tell me what you'd like to change.",
    thanks: "Thanks. Your delivery update is saved.",
  },
  hinglish: {
    stop_confirm: "Aap opt out ho gaye hain. Hum aapko dobara message nahi karenge.",
    no_promise: "Main refund, discount, free delivery ya cashback offer nahi kar sakta. Main naya delivery attempt ya return arrange karne mein help kar sakta hoon.",
    abuse_closure: "Main yeh chat yahan end kar raha hoon. Agar aapko aur help chahiye toh delivery desk aapse follow up karega.",
    handoff: "Maine yeh delivery desk ko bhej diya hai. Woh aapse follow up karenge.",
    write_failed_handoff: "Maine yeh delivery desk ko bhej diya hai. Woh aapse follow up karenge. Aapki delivery details abhi change nahi hui hain.",
    redirect: "Main sirf is parcel ki delivery mein help kar sakta hoon. Kya aap reschedule, address correct, ya koi aur delivery option chahte hain?",
    reminder: "Ek chhota reminder: please reply karein taaki hum aapki delivery fix kar sakein.",
    ask_pincode: "Please delivery address ka sahi 6-digit pincode batayein.",
    pincode_unserved: "Is pincode par delivery nahi ho sakti. Please koi serviceable pincode ya doosra address batayein.",
    pincode_transient: "Abhi pincode verify nahi ho paya. Please thoda wait karke dobara try karein, ya main aapko delivery desk se connect kar deta hoon.",
    invalid_date: "Please aaj se 3 din tak ki delivery date choose karein, Sunday ke alawa.",
    ambiguous_date: "Confirm karne ke liye, aap kaunsi date chahte hain? Please din aur date batayein.",
    invalid_slot: "Please delivery time choose karein: morning, afternoon, ya evening.",
    already_opted_out: "Aap pehle hi opt out kar chuke hain. Hum aapko dobara message nahi karenge.",
    need_confirm: "Summary confirm karne ke liye please yes reply karein, ya batayein kya change karna hai.",
    thanks: "Thanks. Aapki delivery update save ho gayi hai.",
  },
  hi: {
    stop_confirm: "आपने ऑप्ट-आउट कर दिया है। हम आपको दोबारा संदेश नहीं भेजेंगे।",
    no_promise: "मैं रिफंड, छूट, मुफ्त डिलीवरी या कैशबैक की पेशकश नहीं कर सकता। मैं नया डिलीवरी प्रयास या वापसी की व्यवस्था में मदद कर सकता हूँ।",
    abuse_closure: "मैं यह बातचीत यहीं समाप्त कर रहा हूँ। अगर आपको और मदद चाहिए तो डिलीवरी डेस्क आपसे संपर्क करेगा।",
    handoff: "मैंने यह जानकारी डिलीवरी डेस्क को भेज दी है। वे आपसे संपर्क करेंगे।",
    write_failed_handoff: "मैंने यह जानकारी डिलीवरी डेस्क को भेज दी है। वे आपसे संपर्क करेंगे। आपकी डिलीवरी जानकारी अभी बदली नहीं गई है।",
    redirect: "मैं सिर्फ इस पार्सल की डिलीवरी में मदद कर सकता हूँ। क्या आप री-शेड्यूल, पता सुधार, या कोई अन्य डिलीवरी विकल्प चाहते हैं?",
    reminder: "एक छोटा रिमाइंडर: कृपया जवाब दें ताकि हम आपकी डिलीवरी ठीक कर सकें।",
    ask_pincode: "कृपया डिलीवरी पता का सही 6 अंकों का पिनकोड बताएं।",
    pincode_unserved: "इस पिनकोड पर डिलीवरी नहीं हो सकती। कृपया कोई सेवा योग्य पिनकोड या दूसरा पता बताएं।",
    pincode_transient: "अभी पिनकोड की पुष्टि नहीं हो पाई। कृपया थोड़ा इंतजार करके दोबारा कोशिश करें, या मैं आपको डिलीवरी डेस्क से जोड़ सकता हूँ।",
    invalid_date: "कृपया आज से 3 दिन तक की डिलीवरी तारीख चुनें, रविवार को छोड़कर।",
    ambiguous_date: "पुष्टि के लिए, आप कौन सी तारीख चाहते हैं? कृपया दिन और तारीख बताएं।",
    invalid_slot: "कृपया डिलीवरी का समय चुनें: सुबह, दोपहर, या शाम।",
    already_opted_out: "आप पहले ही ऑप्ट-आउट कर चुके हैं। हम आपको दोबारा संदेश नहीं भेजेंगे।",
    need_confirm: "सारांश की पुष्टि के लिए कृपया हाँ/yes लिखें, या बताएं क्या बदलना है।",
    thanks: "धन्यवाद। आपकी डिलीवरी जानकारी सेव हो गई है।",
  },
  ta: {
    stop_confirm: "நீங்கள் விலகிவிட்டீர்கள். இனி உங்களுக்கு நாங்கள் செய்தி அனுப்ப மாட்டோம்.",
    no_promise: "நான் பணத்தை திரும்ப, தள்ளுபடி, இலவச டெலிவரி அல்லது கேஷ்பேக் வழங்க முடியாது. புதிய டெலிவரி முயற்சி அல்லது திருப்பி அனுப்புவதற்கு உதவ முடியும்.",
    abuse_closure: "இந்த உரையாடலை இங்கே முடிக்கிறேன். மேலும் உதவி தேவைப்பட்டால் டெலிவரி டெஸ்க் உங்களை தொடர்பு கொள்ளும்.",
    handoff: "இதை டெலிவரி டெஸ்கிற்கு அனுப்பிவிட்டேன். அவர்கள் உங்களை தொடர்பு கொள்வார்கள்.",
    write_failed_handoff: "இதை டெலிவரி டெஸ்கிற்கு அனுப்பிவிட்டேன். அவர்கள் உங்களை தொடர்பு கொள்வார்கள். உங்கள் டெலிவரி விவரங்கள் இன்னும் மாற்றப்படவில்லை.",
    redirect: "இந்த பார்சலின் டெலிவரிக்கு மட்டுமே நான் உதவ முடியும். மறுதிட்டமிடல், முகவரி திருத்தம் அல்லது வேறு டெலிவரி விருப்பம் வேண்டுமா?",
    reminder: "ஒரு சிறு நினைவூட்டல்: உங்கள் டெலிவரியை சரி செய்ய பதிலளிக்கவும்.",
    ask_pincode: "டெலிவரி முகவரியின் சரியான 6 இலக்க பின்கோடை பகிருங்கள்.",
    pincode_unserved: "இந்த பின்கோடிற்கு டெலிவரி செய்ய முடியாது. சேவை பெறக்கூடிய பின்கோட் அல்லது வேறு முகவரியை பகிருங்கள்.",
    pincode_transient: "இப்போது பின்கோடை சரிபார்க்க முடியவில்லை. சிறிது காத்திருந்து மீண்டும் முயற்சிக்கவும், அல்லது டெலிவரி டெஸ்குடன் இணைக்கிறேன்.",
    invalid_date: "இன்று முதல் 3 நாட்களுக்குள் டெலிவரி தேதியை தேர்வு செய்யவும், ஞாயிற்றுக்கிழமை தவிர.",
    ambiguous_date: "உறுதிப்படுத்த, எந்த தேதி வேண்டும்? நாள் மற்றும் தேதியை பகிருங்கள்.",
    invalid_slot: "டெலிவரி நேரத்தை தேர்வு செய்யவும்: காலை, மதியம் அல்லது மாலை.",
    already_opted_out: "நீங்கள் ஏற்கனவே விலகிவிட்டீர்கள். இனி செய்தி அனுப்ப மாட்டோம்.",
    need_confirm: "சுருக்கத்தை உறுதிப்படுத்த ஆம்/yes என்று பதிலளிக்கவும், அல்லது என்ன மாற்ற வேண்டும் என்று கூறவும்.",
    thanks: "நன்றி. உங்கள் டெலிவரி புதுப்பிப்பு சேமிக்கப்பட்டது.",
  },
};

export function getTemplate(language: SupportedLanguage, key: TemplateKey): string {
  return TEMPLATES[language][key];
}

const WEEKDAYS: Record<SupportedLanguage, readonly string[]> = {
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  hinglish: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  hi: ['रविवार', 'सोमवार', 'मंगलवार', 'बुधवार', 'गुरुवार', 'शुक्रवार', 'शनिवार'],
  ta: ['ஞாயிறு', 'திங்கள்', 'செவ்வாய்', 'புதன்', 'வியாழன்', 'வெள்ளி', 'சனி'],
};

export function weekdayForDate(date: string, language: SupportedLanguage): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return WEEKDAYS[language][parsed.getUTCDay()] ?? date;
}

const SLOT_LABELS: Record<SupportedLanguage, Record<TmsSlot, string>> = {
  en: { morning: 'morning (9am-12pm)', afternoon: 'afternoon (12pm-4pm)', evening: 'evening (4pm-8pm)' },
  hinglish: { morning: 'morning (9am-12pm)', afternoon: 'afternoon (12pm-4pm)', evening: 'evening (4pm-8pm)' },
  hi: { morning: 'सुबह (9am-12pm)', afternoon: 'दोपहर (12pm-4pm)', evening: 'शाम (4pm-8pm)' },
  ta: { morning: 'காலை (9am-12pm)', afternoon: 'மதியம் (12pm-4pm)', evening: 'மாலை (4pm-8pm)' },
};

export function buildReattemptConfirmation(
  language: SupportedLanguage,
  input: { date: string; slot: TmsSlot },
): string {
  const weekday = weekdayForDate(input.date, language);
  const slot = SLOT_LABELS[language][input.slot];
  switch (language) {
    case 'hi':
      return `कृपया पुष्टि करें: डिलीवरी ${weekday}, ${input.date}, ${slot} पर फिर से करने की कोशिश की जाएगी। सही है तो हाँ/yes लिखें।`;
    case 'ta':
      return `உறுதிப்படுத்தவும்: ${weekday}, ${input.date}, ${slot} அன்று மீண்டும் டெலிவரி முயற்சிக்கப்படும். சரியானால் ஆம்/yes என்று பதிலளிக்கவும்.`;
    case 'hinglish':
      return `Please confirm: reattempt ${weekday}, ${input.date}, ${slot}. Sahi hai toh yes likhein.`;
    case 'en':
    default:
      return `Please confirm: reattempt on ${weekday}, ${input.date}, ${slot}. Reply yes if this is correct.`;
  }
}

export function buildAddressConfirmation(
  language: SupportedLanguage,
  address: { line1: string; landmark: string; city: string; pincode: string },
): string {
  const summary = `${address.line1}, ${address.landmark}, ${address.city} ${address.pincode}`;
  switch (language) {
    case 'hi':
      return `कृपया पता की पुष्टि करें: ${summary}. सही है तो हाँ/yes लिखें।`;
    case 'ta':
      return `முகவரியை உறுதிப்படுத்தவும்: ${summary}. சரியானால் ஆம்/yes என்று பதிலளிக்கவும்.`;
    case 'hinglish':
      return `Please address confirm karein: ${summary}. Sahi hai toh yes likhein.`;
    case 'en':
    default:
      return `Please confirm the address: ${summary}. Reply yes if this is correct.`;
  }
}

export function buildPrepaidConfirmation(language: SupportedLanguage): string {
  switch (language) {
    case 'hi':
      return 'कृपया पुष्टि करें: हम आपके ऑर्डर को COD से prepaid में बदल देंगे; TMS आपको payment link भेजेगा। सही है तो हाँ/yes लिखें।';
    case 'ta':
      return 'உறுதிப்படுத்தவும்: உங்கள் ஆர்டரை COD-இலிருந்து prepaid ஆக மாற்றுவோம்; TMS உங்களுக்கு payment link அனுப்பும். சரியானால் ஆம்/yes என்று பதிலளிக்கவும்.';
    case 'hinglish':
      return 'Please confirm: hum aapka order COD se prepaid kar denge; TMS aapko payment link bhejega. Sahi hai toh yes likhein.';
    case 'en':
    default:
      return 'Please confirm: switch your order from COD to prepaid. The TMS will send you a payment link. Reply yes if this is correct.';
  }
}

export function buildRtoConfirmation(language: SupportedLanguage): string {
  switch (language) {
    case 'hi':
      return 'कृपया पुष्टि करें: हम इस पार्सल को वापस भेजने (RTO) के लिए चिह्नित कर देंगे। सही है तो हाँ/yes लिखें।';
    case 'ta':
      return 'உறுதிப்படுத்தவும்: இந்த பார்சலை திரும்ப அனுப்ப RTO என குறிப்பிடுவோம். சரியானால் ஆம்/yes என்று பதிலளிக்கவும்.';
    case 'hinglish':
      return 'Please confirm: hum is parcel ko return (RTO) ke liye mark kar denge. Sahi hai toh yes likhein.';
    case 'en':
    default:
      return 'Please confirm: mark this parcel for return (RTO). Reply yes if this is correct.';
  }
}

export function buildMissingFieldsPrompt(
  language: SupportedLanguage,
  missingFields: readonly string[],
): string {
  const fields = missingFields.join(', ');
  switch (language) {
    case 'hi':
      return `कृपया पता की ये जानकारी दें: ${fields}.`;
    case 'ta':
      return `முகவரியின் இந்த விவரங்களை பகிருங்கள்: ${fields}.`;
    case 'hinglish':
      return `Please address ki yeh details batayein: ${fields}.`;
    case 'en':
    default:
      return `Please share these address details: ${fields}.`;
  }
}

const OPENINGS: Record<TmsReasonCode, Record<SupportedLanguage, string>> = {
  CUSTOMER_NOT_REACHABLE: {
    en: "Hi, we tried to deliver your parcel but couldn't reach you. Would you like to schedule another delivery attempt?",
    hinglish: "Hi, hum aapka parcel deliver karne aaye the lekin aapse contact nahi ho paya. Kya aap dobara delivery schedule karna chahte hain?",
    hi: "नमस्ते, हम आपका पार्सल डिलीवर करने आए थे लेकिन आपसे संपर्क नहीं हो पाया। क्या आप दोबारा डिलीवरी शेड्यूल करना चाहते हैं?",
    ta: "வணக்கம், உங்கள் பார்சலை டெலிவரி செய்ய வந்தோம், ஆனால் உங்களை தொடர்பு கொள்ள முடியவில்லை. மீண்டும் டெலிவரி திட்டமிட விரும்புகிறீர்களா?",
  },
  ADDRESS_ISSUE: {
    en: "Hi, we couldn't deliver your parcel because the address needs a correction. Please share the full address: house/flat number, street, landmark, city, and 6-digit pincode.",
    hinglish: "Hi, aapke parcel ka address theek nahi tha isliye delivery nahi ho payi. Please poora address batayein: house/flat number, street, landmark, city aur 6-digit pincode.",
    hi: "नमस्ते, पता सही न होने के कारण आपका पार्सल डिलीवर नहीं हो पाया। कृपया पूरा पता बताएं: मकान/फ्लैट नंबर, गली, लैंडमार्क, शहर और 6 अंकों का पिनकोड।",
    ta: "வணக்கம், முகவரி சரியில்லாததால் உங்கள் பார்சலை டெலிவரி செய்ய முடியவில்லை. முழு முகவரியை பகிருங்கள்: வீடு/பிளாட் எண், தெரு, அடையாள இடம், நகரம் மற்றும் 6 இலக்க பின்கோடு.",
  },
  FUTURE_DELIVERY_REQUESTED: {
    en: "Hi, we couldn't deliver your parcel. Please tell us the day and time slot you prefer (morning, afternoon, or evening) for a new delivery attempt.",
    hinglish: "Hi, aapka parcel deliver nahi ho paya. Please batayein aap kis din aur time slot (morning, afternoon, ya evening) par delivery chahte hain.",
    hi: "नमस्ते, आपका पार्सल डिलीवर नहीं हो पाया। कृपया बताएं आप किस दिन और समय (सुबह, दोपहर या शाम) पर डिलीवरी चाहते हैं।",
    ta: "வணக்கம், உங்கள் பார்சல் டெலிவரி ஆகவில்லை. எந்த நாள் மற்றும் நேரத்தில் (காலை, மதியம் அல்லது மாலை) டெலிவரி வேண்டும் என்று கூறுங்கள்.",
  },
  CUSTOMER_REFUSED: {
    en: "Hi, the courier reported that the parcel was refused. Was this parcel ordered by you, and would you like it delivered or returned?",
    hinglish: "Hi, courier ne bataya ki parcel refuse kar diya gaya tha. Kya yeh parcel aapne order kiya tha, aur kya aap ise delivered chahte hain ya return?",
    hi: "नमस्ते, कूरियर ने बताया कि पार्सल लेने से मना कर दिया गया था। क्या यह पार्सल आपने ऑर्डर किया था, और क्या आप इसे पाना चाहते हैं या वापस करना चाहते हैं?",
    ta: "வணக்கம், பார்சலை பெற மறுத்ததாக கூரியர் தெரிவித்தார். இந்த பார்சலை நீங்கள் ஆர்டர் செய்தீர்களா, அதை பெற விரும்புகிறீர்களா அல்லது திருப்பி அனுப்ப விரும்புகிறீர்களா?",
  },
  COD_NOT_READY: {
    en: "Hi, the parcel is ready but cash on delivery wasn't available. Would you like to pay online (prepaid) instead, or schedule another delivery attempt?",
    hinglish: "Hi, parcel ready hai lekin COD par cash nahi tha. Kya aap online (prepaid) pay karna chahenge, ya dobara delivery schedule karein?",
    hi: "नमस्ते, पार्सल तैयार है लेकिन COD पर नकद उपलब्ध नहीं था। क्या आप ऑनलाइन (prepaid) भुगतान करना चाहेंगे, या दोबारा डिलीवरी शेड्यूल करेंगे?",
    ta: "வணக்கம், பார்சல் தயாராக உள்ளது ஆனால் COD-க்கு பணம் இல்லை. ஆன்லைனில் (prepaid) செலுத்த விரும்புகிறீர்களா, அல்லது மீண்டும் டெலிவரி திட்டமிட விரும்புகிறீர்களா?",
  },
};

export function buildOpening(reason: TmsReasonCode, language: SupportedLanguage): string {
  return OPENINGS[reason][language];
}

export function buildCodOpeningWithoutPrepaid(language: SupportedLanguage): string {
  switch (language) {
    case 'hi':
      return 'नमस्ते, पार्सल तैयार है लेकिन COD पर नकद उपलब्ध नहीं था। क्या आप दोबारा डिलीवरी शेड्यूल करना चाहेंगे?';
    case 'ta':
      return 'வணக்கம், பார்சல் தயாராக உள்ளது ஆனால் COD-க்கு பணம் இல்லை. மீண்டும் டெலிவரி திட்டமிட விரும்புகிறீர்களா?';
    case 'hinglish':
      return 'Hi, parcel ready hai lekin COD par cash nahi tha. Kya aap dobara delivery schedule karna chahenge?';
    case 'en':
    default:
      return "Hi, the parcel is ready but cash on delivery wasn't available. Would you like to schedule another delivery attempt?";
  }
}

export function buildGenericOpening(language: SupportedLanguage): string {
  switch (language) {
    case 'hi':
      return 'नमस्ते, आपकी डिलीवरी में हम कैसे मदद कर सकते हैं?';
    case 'ta':
      return 'வணக்கம், உங்கள் டெலிவரியில் நாங்கள் எப்படி உதவ முடியும்?';
    case 'hinglish':
      return 'Hi, aapki delivery mein hum kaise help kar sakte hain?';
    case 'en':
    default:
      return 'Hi, how can we help with your delivery?';
  }
}

export function buildOptOutConfirmation(language: SupportedLanguage): string {
  return getTemplate(language, 'stop_confirm');
}
