const TOKEN = "https://oauth2.googleapis.com/token";
const LOOKUP = "https://identitytoolkit.googleapis.com/v1/accounts:lookup";
const API = "https://firestore.googleapis.com/v1/projects/";

function reply(body, status, origin) {
  return new Response(JSON.stringify(body), { status, headers: {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Vary": "Origin"
  }});
}
function b64url(value) {
  const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(value);
  let raw = ""; bytes.forEach(x => raw += String.fromCharCode(x));
  return btoa(raw).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
}
async function accessToken(sa) {
  const now = Math.floor(Date.now()/1000);
  const head = b64url(JSON.stringify({alg:"RS256",typ:"JWT"}));
  const claim = b64url(JSON.stringify({iss:sa.client_email,scope:"https://www.googleapis.com/auth/cloud-platform",aud:TOKEN,iat:now,exp:now+3600}));
  const pem = sa.private_key.replace(/-----[^-]+-----|\s/g,"");
  const keyBytes = Uint8Array.from(atob(pem), c=>c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8",keyBytes,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5",key,new TextEncoder().encode(head+"."+claim));
  const assertion = head+"."+claim+"."+b64url(new Uint8Array(sig));
  const res = await fetch(TOKEN,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({grant_type:"urn:ietf:params:oauth:grant-type:jwt-bearer",assertion})});
  const data = await res.json();
  if(!res.ok || !data.access_token) throw new Error(data.error_description || "Google service account authentication failed");
  return data.access_token;
}
async function google(url, token, method, body) {
  const res = await fetch(url,{method,headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});
  const data = await res.json().catch(()=>({}));
  if(!res.ok) throw new Error(data.error?.message || "Google API error "+res.status);
  return data;
}
const str = value => ({stringValue:String(value)});
export default { async fetch(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = env.ALLOWED_ORIGIN || "https://easypay-ng.github.io";
  if(request.method==="OPTIONS") return reply({},204,allowed);
  if(request.method!=="POST" || new URL(request.url).pathname!=="/moderate") return reply({error:"Not found"},404,allowed);
  try {
    const bearer = request.headers.get("Authorization") || "";
    const idToken = bearer.startsWith("Bearer ") ? bearer.slice(7) : "";
    if(!idToken) return reply({error:"Sign in again."},401,allowed);
    const input = await request.json();
    const uid = String(input.userId||"").trim();
    const status = String(input.status||"").trim().toLowerCase();
    const reason = String(input.reason||"").trim().slice(0,500);
    if(!uid || !["active","suspended","banned","deactivated"].includes(status)) return reply({error:"Invalid moderation request."},400,allowed);
    if(status!=="active" && reason.length<3) return reply({error:"A reason of at least three characters is required."},400,allowed);
    const check = await fetch(LOOKUP+"?key="+encodeURIComponent(env.FIREBASE_WEB_API_KEY),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({idToken})});
    const verified = await check.json();
    const admin = verified.users?.[0];
    if(!check.ok || !admin || admin.disabled) return reply({error:"Admin session invalid or expired. Sign in again."},401,allowed);
    const admins=(env.ADMIN_EMAILS||"beniwealth70@gmail.com,baasituoppor01@gmail.com").split(",").map(x=>x.trim().toLowerCase());
    const email=String(admin.email||"").toLowerCase();
    if(!admins.includes(email)) return reply({error:"Administrator access required."},403,allowed);
    if(admin.localId===uid) return reply({error:"You cannot moderate your own account."},400,allowed);
    const project=env.FIREBASE_PROJECT_ID||"cashclique-31718";
    const sa=JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    const token=await accessToken(sa);
    const disabled=status==="banned"||status==="deactivated";
    await google("https://identitytoolkit.googleapis.com/v1/projects/"+project+"/accounts:update?updateMask=disabled",token,"POST",{localId:uid,disabled});
    const why=reason || "Access restored by administrator";
    const now=new Date().toISOString();
    const fields={
      accountStatus:str(status),accountStatusReason:str(why),accountStatusUpdatedAt:{timestampValue:now},
      accountStatusUpdatedBy:str(admin.localId),suspended:{booleanValue:status==="suspended"},
      banned:{booleanValue:status==="banned"},deactivated:{booleanValue:status==="deactivated"}
    };
    const doc=API+project+"/databases/(default)/documents/users/"+encodeURIComponent(uid);
    await google(doc+"?updateMask.fieldPaths=accountStatus&updateMask.fieldPaths=accountStatusReason&updateMask.fieldPaths=accountStatusUpdatedAt&updateMask.fieldPaths=accountStatusUpdatedBy&updateMask.fieldPaths=suspended&updateMask.fieldPaths=banned&updateMask.fieldPaths=deactivated",token,"PATCH",{fields});
    await google(API+project+"/databases/(default)/documents/accountModerationLog",token,"POST",{fields:{
      userId:str(uid),status:str(status),reason:str(why),adminId:str(admin.localId),adminEmail:str(email),createdAt:{timestampValue:now}
    }});
    return reply({ok:true,userId:uid,status,authDisabled:disabled},200,allowed);
  } catch(error) {
    console.error("Moderation API failed:",error);
    return reply({error:"Moderation failed. Check Cloudflare Worker logs.",detail:error.message||"Unknown error"},500,allowed);
  }
}};
