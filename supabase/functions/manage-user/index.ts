import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };
serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url=Deno.env.get('SUPABASE_URL')!, anon=Deno.env.get('SUPABASE_ANON_KEY')!;
    const service=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const auth=createClient(url,anon,{global:{headers:{Authorization:req.headers.get('Authorization')||''}}});
    const {data:{user},error:authError}=await auth.auth.getUser();
    if(authError||!user)return Response.json({error:'Inicia sesión para administrar cuentas.'},{status:401,headers:cors});
    const db=createClient(url,service);
    const {data:actor}=await db.from('profiles').select('role,is_active').eq('id',user.id).single();
    if(!['fullstack','admin'].includes(actor?.role||'')||actor?.is_active!==true)
      return Response.json({error:'Solo fullstack puede cambiar el estado de las cuentas.'},{status:403,headers:cors});

    const {userId,active}=await req.json();
    if(typeof userId!=='string'||typeof active!=='boolean')
      return Response.json({error:'Solicitud inválida.'},{status:400,headers:cors});
    if(userId===user.id)return Response.json({error:'No puedes desactivar tu propia cuenta.'},{status:400,headers:cors});
    const {data:target,error:targetError}=await db.from('profiles').select('id,role,is_active').eq('id',userId).single();
    if(targetError||!target)return Response.json({error:'No se encontró la cuenta.'},{status:404,headers:cors});
    if(['fullstack','admin'].includes(target.role))
      return Response.json({error:'Las cuentas fullstack están protegidas y no se pueden cambiar desde este panel.'},{status:403,headers:cors});
    if(target.is_active===active)return Response.json({id:userId,is_active:active},{headers:cors});

    const {error:updateError}=await db.from('profiles').update({is_active:active}).eq('id',userId);
    if(updateError)throw updateError;
    return Response.json({id:userId,is_active:active},{headers:cors});
  } catch(error) {
    return Response.json({error:error instanceof Error?error.message:'No se pudo cambiar el estado de la cuenta.'},{status:400,headers:cors});
  }
});
