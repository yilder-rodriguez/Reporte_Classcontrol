// =====================================================
//  Configuración de Supabase
//  Supabase → Project Settings → API
//  - Project URL
//  - anon public key  (es pública por diseño; la seguridad
//    la dan las políticas RLS de supabase/schema.sql)
//  NUNCA pegues aquí la service_role key.
// =====================================================
const CONFIG = {
  SUPABASE_URL: 'https://TU-PROYECTO.supabase.co',
  SUPABASE_ANON_KEY: 'TU-ANON-PUBLIC-KEY'
};
