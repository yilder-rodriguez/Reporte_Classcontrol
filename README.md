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

## 2. Usuarios y administrador

- Cada integrante se registra desde la pestaña **Registrarme** (se crea su perfil automáticamente).
- Para convertir a alguien en administrador, ejecuta en el SQL Editor:

```sql
update public.profiles set role = 'admin'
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
| **Integrante** | Crear reportes con evidencias, ver solo los suyos, editar/eliminar mientras no estén aprobados |
| **Administrador** | Ver todos los reportes, aprobar / rechazar con comentario, ver quién no ha entregado, exportar CSV |

- Un "fin de semana" se identifica por su **sábado**; si eliges otra fecha, se ajusta automáticamente al sábado correspondiente.
- Los archivos van a un bucket **privado**; se muestran con enlaces firmados temporales (1 hora).
- Un integrante **no puede aprobarse a sí mismo**: el estado solo cambia mediante la función `review_report`, que verifica que el usuario sea admin.
- El panel "Sin entrega" no cuenta a los administradores.

## Notas del plan gratuito

- Los proyectos Free se **pausan tras una semana sin actividad**; si pasa, se reactivan desde el panel de Supabase. Con uso semanal normalmente no ocurre.
- El tamaño máximo por archivo en la app es 10 MB (editable en `MAX_FILE_MB` dentro de `js/app.js`); el plan Free incluye 1 GB de almacenamiento.

## ¿Y Java?

Para esta primera versión **no hace falta backend**: el navegador habla directo con Supabase y la seguridad está en la base de datos. Java (Spring Boot) tendría sentido más adelante si quieres, por ejemplo, generar PDFs de los reportes, enviar recordatorios por correo los viernes o integrarlo con otro sistema. En ese caso se conectaría a la misma base de Supabase por JDBC (usando la cadena de conexión del *pooler*) o validando el JWT de Supabase.
