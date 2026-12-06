import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };
serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url=Deno.env.get('SUPABASE_URL')!, anon=Deno.env.get('SUPABASE_ANON_KEY')!;
    const service=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const auth=createClient(url,anon,{global:{headers:{Authorization:req.headers.get('Authorization')||''}}});
    const {data:{user},error}=await auth.auth.getUser();
    if(error||!user)return new Response('No autorizado',{status:401,headers:cors});
    const db=createClient(url,service);
    const {data:profile}=await db.from('profiles').select('role,is_active').eq('id',user.id).single();
    if(!['fullstack','admin'].includes(profile?.role||'')||profile?.is_active===false)return new Response('Solo una cuenta fullstack activa puede crear usuarios',{status:403,headers:cors});

    const {fullName,email,password,role}=await req.json();
    if(!fullName?.trim()||!email?.trim()||typeof password!=='string'||password.length<8||!['backend','frontend','documentor','gerente'].includes(role))
      return new Response('Revisa el nombre, correo, rol y contraseña (mínimo 8 caracteres).',{status:400,headers:cors});
    const {data:created,error:createError}=await db.auth.admin.createUser({
      email:email.trim(),password,email_confirm:true,
      user_metadata:{full_name:fullName.trim(),role}
    });
    if(createError){
      if(/Database error saving new user|profiles_role_check|check constraint/i.test(createError.message))
        return Response.json({error:'La base de datos aún tiene la regla antigua de roles. Ejecuta supabase/migrations/20261206_user_accounts.sql en el SQL Editor y vuelve a intentar.'},{status:400,headers:cors});
      throw createError;
    }
    if(role==='gerente'){
      const {error:roleError}=await db.from('profiles').update({role:'gerente'}).eq('id',created.user.id);
      if(roleError){
        await db.auth.admin.deleteUser(created.user.id);
        throw roleError;
      }
    }
    return Response.json({id:created.user.id,fullName:fullName.trim(),email:created.user.email,role},{headers:cors});
  } catch(error) {
    const message=error instanceof Error?error.message:'Error al crear el usuario';
    return Response.json({error:message},{status:400,headers:cors});
  }
});
