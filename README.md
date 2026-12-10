# Reportes ClassControl

Aplicación web para organizar los reportes semanales de ClassControl. Cada integrante entrega una descripción y evidencias; el equipo fullstack define las fechas, revisa las entregas y ve quién tiene reportes pendientes.

## Contenido

- [Tecnologías y lenguajes](#tecnologías-y-lenguajes)
- [Roles](#roles)
- [Funciones del sistema](#funciones-del-sistema)
- [Estructura del proyecto](#estructura-del-proyecto)
- [Instalación y configuración](#instalación-y-configuración)
- [Correos con Brevo](#correos-con-brevo)
- [Seguridad y notas](#seguridad-y-notas)

## Tecnologías y lenguajes

| Tecnología o lenguaje | Uso en este proyecto |
| --- | --- |
| **HTML5** | Estructura de las pantallas: inicio de sesión, reportes, formularios, panel de equipo y ventanas de detalle. |
| **CSS3** | Colores, distribución, estilos propios y adaptación a pantallas pequeñas. Se complementa con Bootstrap. |
| **JavaScript (ES2020+)** | Interacción de la página, validación de formularios, carga de archivos, consultas a Supabase, filtros y exportaciones. No necesita compilación. |
| **SQL (PostgreSQL)** | Tablas, índices, funciones, permisos y reglas de acceso de Supabase. El esquema está en `supabase/schema.sql`. |
| **TypeScript** | Funciones de servidor de Supabase (Edge Functions). Se ejecutan con Deno y guardan las credenciales privadas fuera del navegador. |
| **Bootstrap 5** | Componentes visuales y diseño adaptable. Se carga desde CDN. |
| **Supabase** | Inicio de sesión, base de datos PostgreSQL, permisos RLS, almacenamiento privado y ejecución de funciones. |
| **Brevo API** | Envío de correos de fechas límite, entregas y reportes pendientes. |
| **PptxGenJS** | Generación de presentaciones `.pptx` desde el panel de reportes. |
| **ExcelJS** | Generación de libros `.xlsx` con formato e imágenes incrustadas. |

## Roles

| Rol | Acceso |
| --- | --- |
| **Backend** | Crear y consultar sus reportes; adjuntar archivos y pedir un día adicional para entregar. |
| **Frontend** | Las mismas funciones de integrante, con su rol visible en el sistema. |
| **Documentador** | Las mismas funciones de integrante, con su rol visible en el sistema. |
| **Fullstack** | Crear cuentas de los otros roles, configurar fechas límite, revisar reportes y prórrogas, consultar faltantes y exportar información. |
| **Gerente de reportes** | Consultar los reportes del equipo, ver sus imágenes y exportar informes. No puede crear, editar ni borrar reportes o administrar el equipo. |

Fullstack también puede crear equipos, cambiar el rol estándar y asignar integrantes a otro equipo. Cada reporte guarda una copia del rol y del equipo al momento de la entrega para que cambios posteriores no alteren informes anteriores.

El formulario de registro público fue retirado. Fullstack crea las cuentas desde el panel del equipo.

## Funciones del sistema

### Reportes y archivos

- Cada reporte corresponde a un fin de semana, identificado por su sábado.
- Incluye título, descripción larga y hasta **10 imágenes por reporte** (incluye las agregadas después de enviar el reporte).
- Solo se aceptan imágenes rasterizadas de hasta **10 MB cada una**.
- Las imágenes nuevas se cargan a FileBeam mediante la Edge Function `filebeam-upload`; Supabase guarda el reporte, el enlace público y los metadatos, pero no los bytes de la imagen.
- Las exportaciones leen esos enlaces mediante `filebeam-image`, que verifica el acceso con el JWT del usuario y las políticas RLS existentes, solo consulta la evidencia y devuelve los bytes para convertirlos a PNG en el navegador. Esta función no modifica ni borra los archivos ni sus enlaces.
- FileBeam entrega enlaces públicos y su API no documenta borrado. Eliminar el registro del reporte no borra la imagen alojada en FileBeam. Las imágenes antiguas que ya estaban en el bucket privado de Supabase siguen usando sus enlaces temporales.
- El equipo fullstack puede aprobar o rechazar entregas y dejar comentarios.

### Fechas y entregas pendientes

- Fullstack define una fecha y hora de entrega para cada semana.
- Las cuentas de integrante y fullstack ven las próximas fechas programadas en su página de reportes, aunque sean de semanas futuras.
- El integrante ve el tiempo restante en el inicio.
- Después del vencimiento, la base de datos impide enviar el reporte de esa semana.
- El panel muestra quién entregó y quién falta. Fullstack puede enviar un recordatorio por correo a los pendientes con el botón **Avisar**.

### Prórrogas

- Si venció la fecha, los integrantes pueden solicitar una prórroga de un día con una foto y la explicación del motivo.
- Fullstack aprueba o rechaza la solicitud. Si la aprueba, el sistema abre el plazo hasta un día después de la aprobación.

### Exportaciones

- **Excel:** archivo `.xlsx` con formato corporativo y evidencias incrustadas cuando están disponibles.
- **Word:** informe del equipo agrupado por equipo y rol, con descripción completa, fecha, estado, comentarios e imágenes.
- **PowerPoint:** presentación del período con el resumen de integrantes, roles, equipos, descripciones e imágenes incrustadas. Las evidencias que no cargan dentro del tiempo límite se omiten y no detienen la exportación.
- Se puede exportar una semana, un mes o todos los reportes. La semana o mes se toma de la fecha elegida en el filtro de fecha del panel.

Para ejecutar las pruebas de exportación con datos e imágenes simulados (sin conectarse a Supabase):

```bash
node --test tests/report-export.test.js
```

## Estructura del proyecto

```text
.
├── index.html                         # Pantallas de la aplicación
├── style/styles.css                   # Estilos propios
├── js/app.js                          # Interacción, consultas y preparación de informes
├── js/report-export.js                # Generación aislada de Excel y PowerPoint
├── js/config.js                       # URL y clave pública de Supabase
├── assets/classcontrol-icon.png       # Logo e ícono de pestaña
└── supabase/
    ├── schema.sql                     # Tablas, políticas y funciones SQL
    └── functions/
        ├── create-user/index.ts       # Alta segura de integrantes
        ├── brevo-notify/index.ts      # Envío de correos mediante Brevo
        ├── filebeam-upload/index.ts   # Validación y carga de imágenes a FileBeam
        └── filebeam-image/index.ts    # Lectura autorizada de imágenes para exportar
```

## Instalación y configuración

### 1. Preparar Supabase

1. Crea un proyecto en Supabase.
2. En **SQL Editor**, ejecuta el contenido de `supabase/schema.sql`.
3. En **Project Settings → API**, copia la URL del proyecto y la clave pública (`anon`/publishable) a `js/config.js`.
4. En Authentication, desactiva el registro público (**Allow new users to sign up**). La aplicación ya no presenta una pantalla para registrarse.
5. En **Authentication → Users**, crea la primera cuenta fullstack.
6. En SQL Editor, asigna el rol de administración a esa cuenta:

   ```sql
   update public.profiles
   set role = 'fullstack'
   where id = (
     select id from auth.users
     where email = 'correo-del-fullstack@ejemplo.com'
   );
   ```

   El trigger de `schema.sql` crea automáticamente el perfil cuando se crea la cuenta de Auth. Ejecuta el `UPDATE` después de crearla.

### 2. Publicar las funciones de servidor

Instala y autentica Supabase CLI, vincula el proyecto y despliega las Edge Functions:

```bash
supabase login
supabase link --project-ref TU_PROJECT_REF
supabase functions deploy create-user
supabase functions deploy brevo-notify
supabase functions deploy manage-user
supabase functions deploy filebeam-upload
supabase functions deploy filebeam-image
```

En proyectos ya instalados, ejecuta en el SQL Editor las migraciones `supabase/migrations/20261206_filebeam_images.sql`, `supabase/migrations/20261206_team_roles_reports.sql` y `supabase/migrations/20261206_report_manager.sql`. La última agrega el rol gerente y sus permisos de solo lectura. En instalaciones nuevas, el esquema completo ya incluye los cambios.

Fullstack podrá crear cuentas cuando `create-user` esté desplegada. La función solo permite los roles backend, frontend y documentador; no permite crear otros administradores.

### 3. Ejecutar o publicar la página

La aplicación es estática y no necesita un paso de compilación. Para probarla, abre el proyecto con un servidor local estático, como la extensión Live Server. Para publicarla, puedes usar Netlify, Cloudflare Pages, GitHub Pages o Vercel.

En Supabase → **Authentication → URL Configuration**, agrega la dirección publicada como *Site URL* y en *Redirect URLs*.

## Correos con Brevo

Verifica en Brevo el correo remitente que usarás. Después, agrega los secretos a las Edge Functions desde el panel de Supabase (**Edge Functions → Secrets**):

- `BREVO_API_KEY`
- `BREVO_SENDER_EMAIL`
- `BREVO_SENDER_NAME` (opcional)
- `SUPABASE_SERVICE_ROLE_KEY`

Supabase proporciona `SUPABASE_URL` y `SUPABASE_ANON_KEY` a las funciones. Si tu configuración no los proporciona, agrégalos también como secretos. **Nunca guardes la clave de servicio ni la clave de Brevo en `js/config.js` o en el frontend.**

Los correos tienen una plantilla HTML de ClassControl. Se avisa al equipo fullstack cuando alguien entrega (con fecha y hora), a los integrantes cuando se fija la fecha límite y a quienes aún no entregan cuando fullstack pulsa **Avisar**. Los integrantes que ya entregaron o registraron una solicitud de prórroga se excluyen de esos avisos. En **Sin entrega**, fullstack puede enviar un correo individual invitando a solicitar permiso y adjuntar evidencias.

Para habilitar una sola sesión activa por cuenta, ejecuta `supabase/migrations/20261206_active_user_sessions.sql` en el SQL Editor y despliega la Edge Function `user-session`. La app revisa la sesión activa cada 30 segundos, actualiza el panel automáticamente y cierra la sesión después de un minuto sin actividad. Si la migración o la función no se despliegan, el control entre dispositivos no queda activo.

Para que los correos funcionen, `brevo-notify` debe estar desplegada y Brevo debe tener un remitente válido.

## Seguridad y notas

- La clave pública de Supabase puede estar en el navegador; la protección de los datos depende de las políticas RLS del esquema.
- Las claves privadas de Supabase y Brevo se usan solo en Edge Functions.
- La creación de cuentas se valida en servidor: la persona debe iniciar sesión y tener rol fullstack.
- Los integrantes solo consultan sus propios reportes. Fullstack puede consultar los del equipo.
- Las políticas RLS también bloquean reportes enviados después de la fecha límite, aunque se intente usar la API sin la interfaz.
- Los archivos admiten todos los formatos seleccionables por el navegador, pero el tamaño máximo se aplica tanto en la app como en el bucket.
