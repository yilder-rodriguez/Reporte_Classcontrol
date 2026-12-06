# Reportes ClassControl

Sistema para que el equipo de Class Control suba, cada fin de semana, el reporte y las evidencias de su trabajo, y para que el administrador los revise y lleve el control de quién entregó y quién falta.

**Stack:** HTML + Bootstrap 5 + CSS propio + JavaScript (sin build) · Supabase (Auth, Postgres con RLS, Storage).

```
reportes-classcontrol/
├── index.html            ← la app completa (login, reportes, panel admin)
├── css/styles.css        ← tema sobre Bootstrap
├── js/config.js          ← aquí pegas la URL y la anon key de Supabase
├── js/app.js             ← lógica
└── supabase/schema.sql   ← tablas, seguridad (RLS) y bucket de archivos
```

## 1. Crear el proyecto en Supabase

1. Entra a <https://supabase.com> → **New project** (plan Free).
2. Ve a **SQL Editor → New query**, pega todo `supabase/schema.sql` y pulsa **Run**.
   Esto crea las tablas `profiles`, `reports`, `evidences`, las políticas de seguridad y el bucket privado `evidencias`.
3. Ve a **Project Settings → API** y copia:
   - **Project URL**
   - **anon public key**
4. Pégalos en `js/config.js`.

> La anon key es pública por diseño. Lo que protege los datos son las políticas RLS del SQL. **Nunca** pongas la `service_role` key en el frontend.

## 2. Usuarios y roles

- Cada persona elige backend, frontend o documentador al registrarse.
- El rol fullstack tiene acceso de administrador. Asígnalo manualmente a quienes deban administrar el equipo:

```sql
update public.profiles set role = 'fullstack'
where id = (select id from auth.users where email = 'tu-correo@ejemplo.com');
```

- Si no quieres que confirmen el correo (equipo interno), desactívalo en **Authentication → Providers → Email → Confirm email**.

## 3. Publicar el frontend

Supabase aloja la base de datos, la autenticación y los archivos, pero **no sirve páginas HTML estáticas**. Para publicar el frontend usa un hosting estático gratuito, por ejemplo:

- **Netlify** o **Cloudflare Pages**: arrastra la carpeta del proyecto y listo.
- **GitHub Pages**: sube el repo y activa Pages.
- **Vercel**: importa el repo.

Después, en Supabase → **Authentication → URL Configuration**, pon la URL pública como **Site URL** (y agrégala en *Redirect URLs*).

Para probar en local basta con abrir la carpeta con cualquier servidor estático, por ejemplo `npx serve` o la extensión *Live Server* de VS Code.

## Cómo funciona

| Rol | Puede hacer |
| --- | --- |
| **Backend / Frontend / Documentador** | Crear reportes, agregar evidencias y solicitar apoyo o prórroga |
| **Fullstack** | Revisar reportes y prórrogas, fijar fechas límite, ver faltantes y exportar Excel, Word o PowerPoint |

- Un "fin de semana" se identifica por su **sábado**; si eliges otra fecha, se ajusta automáticamente al sábado correspondiente.
- Los archivos van a un bucket **privado**; se muestran con enlaces firmados temporales (1 hora).
- Un integrante **no puede aprobarse a sí mismo**: el estado solo cambia mediante la función `review_report`, que verifica que el usuario sea admin.
- El panel "Sin entrega" no cuenta a fullstack.

## Brevo (correos)

Los avisos se envían desde `supabase/functions/brevo-notify` para que la clave privada de Brevo nunca esté en el navegador. Después de ejecutar el SQL, despliega la función y configura estos secretos en Supabase: `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`, `SUPABASE_URL`, `SUPABASE_ANON_KEY` y `SUPABASE_SERVICE_ROLE_KEY`. La clave de servicio solo va en los secretos de la función.

La función avisa a fullstack cuando se entrega un reporte. Fullstack puede pulsar **Avisar** para enviar un recordatorio a quienes aún faltan para la semana elegida. Para desplegarla, usa Supabase CLI: `supabase functions deploy brevo-notify`.

## Archivos y exportación

Se permite seleccionar cualquier formato de archivo; la app mantiene un máximo de 10 MB por archivo. El límite real también depende del límite configurado para Storage en Supabase. Excel se exporta como CSV compatible con Excel; Word como `.doc`; PowerPoint como `.pptx`.

## Notas del plan gratuito

- Los proyectos Free se **pausan tras una semana sin actividad**; si pasa, se reactivan desde el panel de Supabase. Con uso semanal normalmente no ocurre.
- El tamaño máximo por archivo en la app es 10 MB (editable en `MAX_FILE_MB` dentro de `js/app.js`); el plan Free incluye 1 GB de almacenamiento.

## ¿Y Java?

Para esta primera versión **no hace falta backend**: el navegador habla directo con Supabase y la seguridad está en la base de datos. Java (Spring Boot) tendría sentido más adelante si quieres, por ejemplo, generar PDFs de los reportes, enviar recordatorios por correo los viernes o integrarlo con otro sistema. En ese caso se conectaría a la misma base de Supabase por JDBC (usando la cadena de conexión del *pooler*) o validando el JWT de Supabase.
