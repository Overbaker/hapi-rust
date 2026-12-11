//! Inline agy images (TS `agy/utils/agyPromptContent.ts` and
//! `modules/common/attachmentFile.ts`): eligible image attachments become ACP
//! image blocks when agy advertises `promptCapabilities.image`.
use base64::{engine::general_purpose::STANDARD, Engine};
use hapi_wrapper_core::rpc::handlers::uploads;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    fs::{File, Metadata},
    io::{self, Read},
    path::Path,
    sync::Arc,
};

/// Decoded image bytes one prompt may inline (TS `MAX_UPLOAD_BYTES`).
pub const MAX_UPLOAD_BYTES: u64 = 50 * 1024 * 1024;
const INLINE_IMAGE_MIME_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const BUDGET_EXCEEDED: &str = "Attachment exceeds the remaining image budget";

/// An image attachment riding a queued turn (TS `AgyImageAttachment`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyImageAttachment {
    pub path: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
}

/// JS `String.prototype.trim`.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

fn normalized_mime(mime: &str) -> String {
    js_trim(&mime.to_lowercase()).to_owned()
}

/// Whether an attachment can become an ACP image block (png, jpeg, webp,
/// gif; other attachments keep the `@path` text form).
pub fn is_agy_inline_image_attachment(attachment: &Value) -> bool {
    let Some(mime) = attachment["mimeType"].as_str() else {
        return false;
    };
    let mime = normalized_mime(mime);
    INLINE_IMAGE_MIME_TYPES.contains(&mime.as_str()) || mime == "image/jpg"
}

fn normalize_image_mime_type(mime: &str) -> String {
    let mime = normalized_mime(mime);
    if mime == "image/jpg" {
        "image/jpeg".into()
    } else {
        mime
    }
}

/// The inline-capable images of a message, in input order (TS
/// `agyImageAttachmentsFor`).
pub fn agy_image_attachments_for(attachments: &Value) -> Vec<AgyImageAttachment> {
    attachments
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| is_agy_inline_image_attachment(a))
        .filter_map(|a| {
            Some(AgyImageAttachment {
                path: a["path"].as_str()?.to_owned(),
                mime_type: a["mimeType"].as_str()?.to_owned(),
                filename: a["filename"]
                    .as_str()
                    .filter(|f| !f.is_empty())
                    .map(str::to_owned),
            })
        })
        .collect()
}

/// Non-image attachments as `@path` references before the text; inline
/// images travel separately (TS `formatAgyUserMessage`).
#[cfg(test)]
fn format_agy_user_message(text: &str, attachments: &Value) -> String {
    let refs = attachments
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| !is_agy_inline_image_attachment(a))
        .map(|a| format!("@{}", a["path"].as_str().unwrap_or("undefined")))
        .collect::<Vec<_>>()
        .join(" ");
    if refs.is_empty() {
        text.into()
    } else if text.is_empty() {
        refs
    } else {
        format!("{refs}\n\n{text}")
    }
}

fn split_attachment_header(text: &str) -> (&str, &str, bool) {
    match text.find("\n\n") {
        Some(i) => (&text[..i], &text[i + 2..], true),
        None => (text, "", false),
    }
}

/// The first occurrence of `token` delimited by spaces or the header ends.
fn find_header_token_index(header: &str, token: &str) -> Option<usize> {
    if token.is_empty() {
        return None;
    }
    let bytes = header.as_bytes();
    let mut from = 0;
    while from <= header.len() {
        let idx = from + header[from..].find(token)?;
        let end = idx + token.len();
        let left = idx == 0 || bytes[idx - 1] == b' ';
        let right = end == header.len() || bytes[end] == b' ';
        if left && right {
            return Some(idx);
        }
        from = idx + header[idx..].chars().next().map_or(1, char::len_utf8);
    }
    None
}

fn remove_token_from_header(header: &str, token: &str) -> String {
    let Some(idx) = find_header_token_index(header, token) else {
        return header.into();
    };
    let (before, after) = (&header[..idx], &header[idx + token.len()..]);
    if let Some(before) = before.strip_suffix(' ') {
        format!("{before}{after}")
    } else if let Some(after) = after.strip_prefix(' ') {
        format!("{before}{after}")
    } else {
        format!("{before}{after}")
    }
}

/// Drops the `@path` tokens of encoded images from the header, keeping other
/// references, failed images and the body.
fn strip_attached_image_refs(text: &str, attached: &[&str]) -> String {
    if attached.is_empty() || text.is_empty() {
        return text.into();
    }
    let (header, body, separated) = split_attachment_header(text);
    let mut remaining = header.to_owned();
    for path in attached {
        remaining = remove_token_from_header(&remaining, &format!("@{path}"));
    }
    let remaining = js_trim(&remaining);
    if !separated {
        remaining.into()
    } else if remaining.is_empty() {
        body.into()
    } else if body.is_empty() {
        remaining.into()
    } else {
        format!("{remaining}\n\n{body}")
    }
}

#[cfg(unix)]
fn errno(e: &io::Error) -> Option<(&'static str, &'static str)> {
    Some(match e.raw_os_error()? {
        libc::ENOENT => ("ENOENT", "no such file or directory"),
        libc::ELOOP => ("ELOOP", "too many symbolic links encountered"),
        libc::EACCES => ("EACCES", "permission denied"),
        libc::EPERM => ("EPERM", "operation not permitted"),
        libc::ENOTDIR => ("ENOTDIR", "not a directory"),
        libc::EISDIR => ("EISDIR", "illegal operation on a directory"),
        libc::ENAMETOOLONG => ("ENAMETOOLONG", "name too long"),
        libc::EMFILE => ("EMFILE", "too many open files"),
        libc::ENFILE => ("ENFILE", "file table overflow"),
        libc::EIO => ("EIO", "i/o error"),
        libc::ENXIO => ("ENXIO", "no such device or address"),
        libc::EAGAIN => ("EAGAIN", "resource temporarily unavailable"),
        libc::EBUSY => ("EBUSY", "resource busy or locked"),
        libc::ENOMEM => ("ENOMEM", "not enough memory"),
        libc::EOVERFLOW => ("EOVERFLOW", "value too large for defined data type"),
        libc::ETXTBSY => ("ETXTBSY", "text file is busy"),
        libc::ENODEV => ("ENODEV", "no such device"),
        libc::EBADF => ("EBADF", "bad file descriptor"),
        libc::EINVAL => ("EINVAL", "invalid argument"),
        libc::EINTR => ("EINTR", "interrupted system call"),
        _ => return None,
    })
}

#[cfg(not(unix))]
fn errno(e: &io::Error) -> Option<(&'static str, &'static str)> {
    match e.kind() {
        io::ErrorKind::NotFound => Some(("ENOENT", "no such file or directory")),
        io::ErrorKind::PermissionDenied => Some(("EPERM", "operation not permitted")),
        _ => None,
    }
}

/// Node's fs error text, e.g. `ENOENT: no such file or directory, open '<path>'`.
fn fs_error(e: &io::Error, syscall: &str, path: Option<&Path>) -> String {
    match (errno(e), path) {
        (Some((code, text)), Some(p)) => format!("{code}: {text}, {syscall} '{}'", p.display()),
        (Some((code, text)), None) => format!("{code}: {text}, {syscall}"),
        (None, _) => e.to_string(),
    }
}

/// Reads an attachment through one handle (TS `readBoundedAttachmentFile`):
/// `authorize` sees the opened file's own metadata, and the regular-file,
/// size and growth checks use that same handle, so a replaced path cannot
/// change what is read. The caller authorizes the path for its session.
pub fn read_bounded_attachment_file(
    path: &Path,
    max_bytes: u64,
    authorize: impl FnOnce(&File, &Metadata) -> bool,
) -> Result<Vec<u8>, String> {
    let limit = max_bytes.min(MAX_UPLOAD_BYTES);
    if limit == 0 {
        return Err(BUDGET_EXCEEDED.into());
    }
    let mut options = File::options();
    options.read(true);
    // O_NOFOLLOW closes the window where the registered path is swapped for
    // a symlink; O_NONBLOCK keeps a FIFO from blocking the open (it fails the
    // identity check below).
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    // FILE_FLAG_BACKUP_SEMANTICS, as libuv opens: a directory opens and then
    // fails the type check instead of the open.
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0200_0000);
    }
    let mut file = options
        .open(path)
        .map_err(|e| fs_error(&e, "open", Some(path)))?;
    let meta = file.metadata().map_err(|e| fs_error(&e, "fstat", None))?;
    if !authorize(&file, &meta) {
        return Err("invalid upload path".into());
    }
    if !meta.is_file() {
        return Err("Attachment must be a regular file".into());
    }
    let size = meta.len();
    if size > limit {
        return Err(if limit == MAX_UPLOAD_BYTES {
            "Attachment file too large (max 50MB)".into()
        } else {
            BUDGET_EXCEEDED.into()
        });
    }
    // One sentinel byte past the stat size detects a file that grew.
    let mut data = Vec::with_capacity(size as usize + 1);
    (&mut file)
        .take(size + 1)
        .read_to_end(&mut data)
        .map_err(|e| fs_error(&e, "read", None))?;
    if data.len() as u64 > size {
        return Err("Attachment changed while it was being read".into());
    }
    Ok(data)
}

/// Which files a prompt may read: the uploads of one hub session. Tests stub
/// it as the TS suite mocks `handlers/uploads`.
pub trait UploadAccess: Send + Sync {
    /// TS `isPathWithinUploadDir`.
    fn within(&self, path: &Path) -> bool;
    /// TS `isAuthorizedUploadFile` with the opened handle's identity.
    fn authorized(&self, path: &Path, file: &File, meta: &Metadata) -> bool;
}

/// Uploads this hub session registered through the core upload RPCs.
pub struct SessionUploads(pub String);
impl UploadAccess for SessionUploads {
    fn within(&self, path: &Path) -> bool {
        uploads::is_path_within_upload_dir(path, &self.0)
    }
    fn authorized(&self, path: &Path, file: &File, meta: &Metadata) -> bool {
        uploads::is_authorized_upload_handle(path, &self.0, file, meta)
    }
}

async fn read_image(
    access: Arc<dyn UploadAccess>,
    path: String,
    remaining: u64,
) -> Result<Vec<u8>, String> {
    tokio::task::spawn_blocking(move || {
        let path = Path::new(&path);
        if !access.within(path) {
            return Err("invalid upload path".into());
        }
        read_bounded_attachment_file(path, remaining, |file, meta| {
            access.authorized(path, file, meta)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn text_block(text: impl Into<String>) -> Value {
    let mut block = Map::new();
    block.insert("type".into(), "text".into());
    block.insert("text".into(), Value::String(text.into()));
    Value::Object(block)
}

/// ACP prompt blocks for an agy turn or steer (TS `buildAgyPromptContent`):
/// the optional text block, then one image block per readable attachment in
/// input order. Without image support the missing `@path` references are put
/// back into the header; failed images keep theirs and get a notice.
pub async fn build_agy_prompt_content(
    supports_images: bool,
    text: &str,
    images: &[AgyImageAttachment],
    access: Arc<dyn UploadAccess>,
    mut on_notice: impl FnMut(String),
) -> Vec<Value> {
    if images.is_empty() {
        return vec![text_block(text)];
    }
    if !supports_images {
        let (header, body, separated) = split_attachment_header(text);
        let missing = images
            .iter()
            .map(|i| format!("@{}", i.path))
            .filter(|token| find_header_token_index(header, token).is_none())
            .collect::<Vec<_>>();
        if missing.is_empty() {
            return vec![text_block(text)];
        }
        let missing = missing.join(" ");
        if separated {
            let header = if header.is_empty() {
                missing
            } else {
                format!("{missing} {header}")
            };
            return vec![text_block(if body.is_empty() {
                header
            } else {
                format!("{header}\n\n{body}")
            })];
        }
        return vec![text_block(if text.is_empty() {
            missing
        } else {
            format!("{missing}\n\n{text}")
        })];
    }
    let mut blocks = Vec::new();
    let mut attached = Vec::new();
    let mut total = 0u64;
    for image in images {
        match read_image(access.clone(), image.path.clone(), MAX_UPLOAD_BYTES - total).await {
            Ok(data) => {
                total += data.len() as u64;
                let mut block = Map::new();
                block.insert("type".into(), "image".into());
                block.insert("data".into(), Value::String(STANDARD.encode(&data)));
                block.insert(
                    "mimeType".into(),
                    normalize_image_mime_type(&image.mime_type).into(),
                );
                blocks.push(Value::Object(block));
                attached.push(image.path.as_str());
            }
            Err(detail) => on_notice(format!(
                "Could not attach image {}: {detail}",
                image.filename.as_deref().unwrap_or(&image.path)
            )),
        }
    }
    let remaining = strip_attached_image_refs(text, &attached);
    let mut prompt = Vec::with_capacity(blocks.len() + 1);
    if !remaining.is_empty() || blocks.is_empty() {
        prompt.push(text_block(remaining));
    }
    prompt.extend(blocks);
    prompt
}

#[cfg(test)]
mod tests {
    use super::*;
    use hapi_wrapper_core::rpc::manager::RpcHandlerManager;
    use serde_json::json;
    use std::{fs, io::Write, path::PathBuf, sync::Mutex};

    type Hook = Box<dyn FnOnce(&Path) + Send>;

    /// TS `vi.mock('@/modules/common/handlers/uploads')`; the hook runs
    /// between the handle's `fstat` and its read.
    struct Stub {
        within: bool,
        authorized: bool,
        hook: Mutex<Option<Hook>>,
    }
    fn stub(within: bool, authorized: bool) -> Arc<dyn UploadAccess> {
        Arc::new(Stub {
            within,
            authorized,
            hook: Mutex::new(None),
        })
    }
    fn hooked(hook: impl FnOnce(&Path) + Send + 'static) -> Arc<dyn UploadAccess> {
        Arc::new(Stub {
            within: true,
            authorized: true,
            hook: Mutex::new(Some(Box::new(hook))),
        })
    }
    impl UploadAccess for Stub {
        fn within(&self, _: &Path) -> bool {
            self.within
        }
        fn authorized(&self, path: &Path, _: &File, _: &Metadata) -> bool {
            if let Some(hook) = self.hook.lock().unwrap().take() {
                hook(path);
            }
            self.authorized
        }
    }

    fn attachment(path: &str, mime: &str) -> Value {
        json!({"id":"attachment-1","filename":"file","size":10,"path":path,"mimeType":mime})
    }
    fn image(path: impl Into<String>, mime: &str, filename: Option<&str>) -> AgyImageAttachment {
        AgyImageAttachment {
            path: path.into(),
            mime_type: mime.into(),
            filename: filename.map(str::to_owned),
        }
    }
    fn image_block(bytes: &[u8], mime: &str) -> Value {
        json!({"type":"image","data":STANDARD.encode(bytes),"mimeType":mime})
    }
    async fn build(
        supports: bool,
        text: &str,
        images: &[AgyImageAttachment],
        access: Arc<dyn UploadAccess>,
    ) -> (Vec<Value>, Vec<String>) {
        let mut notices = Vec::new();
        let prompt =
            build_agy_prompt_content(supports, text, images, access, |n| notices.push(n)).await;
        (prompt, notices)
    }
    fn write(dir: &Path, name: &str, bytes: &[u8]) -> String {
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        path.to_string_lossy().into_owned()
    }
    fn sparse(dir: &Path, name: &str, len: u64) -> String {
        let path = dir.join(name);
        File::create(&path).unwrap().set_len(len).unwrap();
        path.to_string_lossy().into_owned()
    }
    const PNG: [u8; 4] = [0x89, 0x50, 0x4e, 0x47];

    #[test]
    fn inline_image_mime_set() {
        for mime in [
            "image/png",
            "image/jpeg",
            "image/jpg",
            "image/webp",
            "image/gif",
            "IMAGE/PNG",
            " image/webp\n",
        ] {
            assert!(
                is_agy_inline_image_attachment(&attachment("/uploads/a", mime)),
                "{mime}"
            );
        }
        for mime in [
            "text/plain",
            "application/pdf",
            "image/heic",
            "image/svg+xml",
            "",
        ] {
            assert!(
                !is_agy_inline_image_attachment(&attachment("/uploads/a", mime)),
                "{mime}"
            );
        }
        assert!(!is_agy_inline_image_attachment(
            &json!({"path":"/uploads/a"})
        ));
        assert_eq!(normalize_image_mime_type(" Image/JPG "), "image/jpeg");
        assert_eq!(normalize_image_mime_type("image/PNG"), "image/png");
    }

    #[test]
    fn user_message_and_image_snapshot() {
        assert_eq!(
            format_agy_user_message(
                "hello",
                &json!([
                    attachment("/uploads/shot.png", "image/png"),
                    attachment("/uploads/notes.txt", "text/plain")
                ])
            ),
            "@/uploads/notes.txt\n\nhello"
        );
        assert_eq!(
            format_agy_user_message(
                "hello",
                &json!([attachment("/uploads/photo.heic", "image/heic")])
            ),
            "@/uploads/photo.heic\n\nhello"
        );
        assert_eq!(format_agy_user_message("hello", &Value::Null), "hello");
        assert_eq!(format_agy_user_message("hello", &json!([])), "hello");

        let mut a = attachment("/uploads/a.png", "image/png");
        a["filename"] = json!("a.png");
        let mut unnamed = attachment("/uploads/d.gif", "image/gif");
        unnamed["filename"] = json!("");
        let images = agy_image_attachments_for(&json!([
            a,
            attachment("/uploads/b.pdf", "application/pdf"),
            attachment("/uploads/c.webp", "image/webp"),
            unnamed
        ]));
        assert_eq!(
            images,
            vec![
                image("/uploads/a.png", "image/png", Some("a.png")),
                image("/uploads/c.webp", "image/webp", Some("file")),
                image("/uploads/d.gif", "image/gif", None),
            ]
        );
        assert_eq!(
            serde_json::to_value(&images).unwrap(),
            json!([
                {"path":"/uploads/a.png","mimeType":"image/png","filename":"a.png"},
                {"path":"/uploads/c.webp","mimeType":"image/webp","filename":"file"},
                {"path":"/uploads/d.gif","mimeType":"image/gif"}
            ])
        );
        assert!(agy_image_attachments_for(&Value::Null).is_empty());
        assert!(agy_image_attachments_for(&json!([attachment(
            "/uploads/b.pdf",
            "application/pdf"
        )]))
        .is_empty());
    }

    #[tokio::test]
    async fn text_only_and_unsupported_image_prompts() {
        let none = stub(true, true);
        assert_eq!(
            build(true, "hello", &[], none.clone()).await,
            (vec![text_block("hello")], vec![])
        );
        let a = [image("/uploads/a.png", "image/png", None)];
        assert_eq!(
            build(false, "hello", &a, none.clone()).await.0,
            vec![text_block("@/uploads/a.png\n\nhello")]
        );
        assert_eq!(
            build(
                false,
                "@/uploads/a.png @/uploads/notes.txt\n\nhello",
                &a,
                none.clone()
            )
            .await
            .0,
            vec![text_block("@/uploads/a.png @/uploads/notes.txt\n\nhello")]
        );
        assert_eq!(
            build(false, "@/uploads/a.png", &a, none.clone()).await.0,
            vec![text_block("@/uploads/a.png")]
        );
        // Only the references the header lacks are put back, in input order.
        let ab = [
            image("/uploads/a.png", "image/png", None),
            image("/uploads/b.png", "image/png", None),
        ];
        assert_eq!(
            build(false, "@/uploads/b.png\n\nhello", &ab, none.clone())
                .await
                .0,
            vec![text_block("@/uploads/a.png @/uploads/b.png\n\nhello")]
        );
        assert_eq!(
            build(false, "\n\nhello", &ab, none.clone()).await.0,
            vec![text_block("@/uploads/a.png @/uploads/b.png\n\nhello")]
        );
        assert_eq!(
            build(false, "@/uploads/notes.txt\n\n", &a, none.clone())
                .await
                .0,
            vec![text_block("@/uploads/a.png @/uploads/notes.txt")]
        );
        assert_eq!(
            build(false, "", &a, none).await,
            (vec![text_block("@/uploads/a.png")], vec![])
        );
    }

    #[tokio::test]
    async fn encodes_images_in_input_order_and_normalizes_jpg() {
        let dir = tempfile::tempdir().unwrap();
        let png = write(dir.path(), "shot.png", &PNG);
        let jpg = write(dir.path(), "photo.jpg", b"jpg");
        let gif = write(dir.path(), "anim.gif", b"gif");
        let (prompt, notices) = build(
            true,
            "look",
            &[
                image(&png, "image/png", Some("shot.png")),
                image(
                    dir.path().join("gone.webp").to_str().unwrap(),
                    "image/webp",
                    None,
                ),
                image(&jpg, "image/jpg", None),
                image(&gif, " IMAGE/GIF", None),
            ],
            stub(true, true),
        )
        .await;
        assert_eq!(
            prompt,
            vec![
                text_block("look"),
                image_block(&PNG, "image/png"),
                image_block(b"jpg", "image/jpeg"),
                image_block(b"gif", "image/gif"),
            ]
        );
        let gone = dir.path().join("gone.webp");
        assert_eq!(
            notices,
            vec![format!(
                "Could not attach image {}: ENOENT: no such file or directory, open '{}'",
                gone.display(),
                gone.display()
            )]
        );
    }

    #[tokio::test]
    async fn unauthorized_images_keep_their_reference_with_a_notice() {
        let dir = tempfile::tempdir().unwrap();
        let png = write(dir.path(), "shot.png", &PNG);
        let shot = [image("/elsewhere/shot.png", "image/png", Some("shot.png"))];
        assert_eq!(
            build(true, "look", &shot, stub(false, true)).await,
            (
                vec![text_block("look")],
                vec!["Could not attach image shot.png: invalid upload path".to_owned()]
            )
        );
        // Inside the upload directory but not the registered file.
        let unregistered = [image(&png, "image/png", None)];
        assert_eq!(
            build(true, &format!("@{png}"), &unregistered, stub(true, false)).await,
            (
                vec![text_block(format!("@{png}"))],
                vec![format!("Could not attach image {png}: invalid upload path")]
            )
        );
    }

    #[tokio::test]
    async fn strips_only_encoded_header_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let png = write(dir.path(), "shot 1.png", &PNG);
        let shot = [image(&png, "image/png", Some("shot 1.png"))];
        assert_eq!(
            build(
                true,
                &format!("@{png} @/uploads/notes.txt\n\ncheck this"),
                &shot,
                stub(true, true)
            )
            .await
            .0,
            vec![
                text_block("@/uploads/notes.txt\n\ncheck this"),
                image_block(&PNG, "image/png")
            ]
        );
        assert_eq!(
            build(true, &format!("@{png}"), &shot, stub(true, true))
                .await
                .0,
            vec![image_block(&PNG, "image/png")]
        );
        assert_eq!(
            build(true, &format!("@{png}"), &shot, stub(false, true))
                .await
                .0,
            vec![text_block(format!("@{png}"))]
        );

        let ok = write(dir.path(), "ok.png", &PNG);
        let missing = dir
            .path()
            .join("missing.png")
            .to_string_lossy()
            .into_owned();
        let pair = [
            image(&ok, "image/png", None),
            image(&missing, "image/png", Some("missing.png")),
        ];
        let (prompt, notices) = build(
            true,
            &format!("@{ok} @{missing}\n\nboth"),
            &pair,
            stub(true, true),
        )
        .await;
        assert_eq!(
            prompt,
            vec![
                text_block(format!("@{missing}\n\nboth")),
                image_block(&PNG, "image/png")
            ]
        );
        assert_eq!(notices.len(), 1);
        assert!(notices[0].starts_with("Could not attach image missing.png: ENOENT: "));

        let ok_only = [image(&ok, "image/png", None)];
        let cases = [
            // A longer token sharing the prefix is not the attachment's.
            (format!("@{ok}.bak @{ok}\n\nx"), format!("@{ok}.bak\n\nx")),
            // Only the header (before the first blank line) is searched.
            (format!("@{ok}\n\nsee @{ok}"), format!("see @{ok}")),
            // A token must be space-delimited, so a second header line keeps it.
            (
                format!("note\n@{ok}\n\nbody"),
                format!("note\n@{ok}\n\nbody"),
            ),
            (format!("a @{ok} b"), "a b".to_owned()),
            (format!("  @{ok}  tail  "), "tail".to_owned()),
            (format!("@{ok} @{ok}\n\nx"), format!("@{ok}\n\nx")),
            (format!("@{ok}\n\n"), String::new()),
        ];
        for (text, expected) in cases {
            let prompt = build(true, &text, &ok_only, stub(true, true)).await.0;
            let mut want = Vec::new();
            if !expected.is_empty() {
                want.push(text_block(expected.clone()));
            }
            want.push(image_block(&PNG, "image/png"));
            assert_eq!(prompt, want, "{text:?}");
        }
        // The same image attached twice drops both of its tokens.
        let twice = [image(&ok, "image/png", None), image(&ok, "image/png", None)];
        assert_eq!(
            build(true, &format!("@{ok} @{ok}\n\nx"), &twice, stub(true, true))
                .await
                .0,
            vec![
                text_block("x"),
                image_block(&PNG, "image/png"),
                image_block(&PNG, "image/png")
            ]
        );
    }

    async fn upload(
        rpc: &RpcHandlerManager,
        session: &str,
        filename: &str,
        bytes: &[u8],
    ) -> PathBuf {
        let params = json!({
            "sessionId": session,
            "filename": filename,
            "content": STANDARD.encode(bytes),
            "mimeType": "image/png",
        });
        let request = json!({"method":"s:uploadFile","params":params.to_string()});
        let response: Value =
            serde_json::from_str(&rpc.handle_request(&request).await.unwrap()).unwrap();
        PathBuf::from(response["path"].as_str().unwrap())
    }

    #[tokio::test]
    async fn owned_uploads_through_the_core_registry() {
        let rpc = RpcHandlerManager::new("s");
        uploads::register(&rpc);
        let (mine, other) = ("agy-prompt-owner", "agy-prompt-other");
        let owned = upload(&rpc, mine, "owned.png", &PNG).await;
        let foreign = upload(&rpc, other, "foreign.png", b"other").await;
        let planted = owned.with_file_name("planted.png");
        fs::write(&planted, b"planted").unwrap();
        // A different file of the same size renamed over an owned upload
        // keeps its path and size but not the upload's identity.
        let replaced = upload(&rpc, mine, "replaced.png", &PNG).await;
        let decoy = owned.with_file_name("decoy.png");
        fs::write(&decoy, [0u8; PNG.len()]).unwrap();
        fs::rename(&decoy, &replaced).unwrap();
        assert_eq!(fs::metadata(&replaced).unwrap().len(), PNG.len() as u64);
        let access: Arc<dyn UploadAccess> = Arc::new(SessionUploads(mine.into()));
        let mut images = [&owned, &foreign, &planted]
            .map(|p| image(p.to_string_lossy(), "image/png", Some("x.png")))
            .to_vec();
        images.push(image(
            replaced.to_string_lossy(),
            "image/png",
            Some("replaced.png"),
        ));
        let (prompt, notices) = build(true, "check", &images, access).await;
        uploads::cleanup_upload_dir(mine);
        uploads::cleanup_upload_dir(other);
        assert_eq!(
            prompt,
            vec![text_block("check"), image_block(&PNG, "image/png")]
        );
        assert_eq!(
            notices,
            vec![
                "Could not attach image x.png: invalid upload path".to_owned(),
                "Could not attach image x.png: invalid upload path".to_owned(),
                "Could not attach image replaced.png: invalid upload path".to_owned(),
            ]
        );
    }

    #[tokio::test]
    async fn same_handle_size_and_growth_checks() {
        let dir = tempfile::tempdir().unwrap();
        // Bytes appended after the handle's stat are caught by the sentinel byte.
        let grown = write(dir.path(), "grown.png", &PNG);
        let growth = hooked(|path| {
            File::options()
                .append(true)
                .open(path)
                .unwrap()
                .write_all(b"more")
                .unwrap();
        });
        assert_eq!(
            build(
                true,
                "x",
                &[image(&grown, "image/png", Some("grown.png"))],
                growth
            )
            .await,
            (
                vec![text_block("x")],
                vec![
                    "Could not attach image grown.png: Attachment changed while it was being read"
                        .to_owned()
                ]
            )
        );

        // A shrunk file reads what is left.
        let shrunk = write(dir.path(), "shrunk.png", &PNG);
        let shrink = hooked(|path| {
            File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_len(2)
                .unwrap();
        });
        assert_eq!(
            build(true, "x", &[image(&shrunk, "image/png", None)], shrink)
                .await
                .0,
            vec![text_block("x"), image_block(&PNG[..2], "image/png")]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn same_handle_type_check_and_no_path_following() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("dir.png");
        fs::create_dir(&sub).unwrap();
        let as_dir = [image(sub.to_string_lossy(), "image/png", Some("dir.png"))];
        assert_eq!(
            build(true, "x", &as_dir, stub(true, true)).await.1,
            vec!["Could not attach image dir.png: Attachment must be a regular file".to_owned()]
        );
        // The identity check runs before the type check.
        assert_eq!(
            build(true, "x", &as_dir, stub(true, false)).await.1,
            vec!["Could not attach image dir.png: invalid upload path".to_owned()]
        );

        // A path replaced after the open still reads the opened file.
        let original = write(dir.path(), "swap.png", &PNG);
        let decoy = write(dir.path(), "decoy.png", b"decoy bytes");
        let swap = hooked(move |path| fs::rename(&decoy, path).unwrap());
        assert_eq!(
            build(true, "x", &[image(&original, "image/png", None)], swap)
                .await
                .0,
            vec![text_block("x"), image_block(&PNG, "image/png")]
        );
        let link = dir.path().join("link.png");
        std::os::unix::fs::symlink(&original, &link).unwrap();
        assert_eq!(
            build(true, "x", &[image(link.to_string_lossy(), "image/png", Some("link.png"))], stub(true, true))
                .await
                .1,
            vec![format!(
                "Could not attach image link.png: ELOOP: too many symbolic links encountered, open '{}'",
                link.display()
            )]
        );
    }

    #[tokio::test]
    async fn aggregate_budget_is_50_mib_inclusive_of_zero_remaining() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let mib50 = sparse(d, "full.png", MAX_UPLOAD_BYTES);
        let over = sparse(d, "over.png", MAX_UPLOAD_BYTES + 1);
        let almost = sparse(d, "almost.png", MAX_UPLOAD_BYTES - 1);
        let one = write(d, "one.png", b"1");
        let two = write(d, "two.png", b"22");
        let empty = write(d, "empty.png", b"");
        let missing = d.join("missing.png").to_string_lossy().into_owned();
        let named = |p: &str, n: &str| image(p, "image/png", Some(n));
        let count = |prompt: &[Value]| prompt.iter().filter(|b| b["type"] == "image").count();

        let (prompt, notices) = build(true, "x", &[named(&over, "over")], stub(true, true)).await;
        assert_eq!(
            (count(&prompt), notices),
            (
                0,
                vec![
                    "Could not attach image over: Attachment file too large (max 50MB)".to_owned()
                ]
            )
        );

        // -1 byte: the last byte of budget still fits.
        let (prompt, notices) = build(
            true,
            "x",
            &[named(&almost, "almost"), named(&one, "one")],
            stub(true, true),
        )
        .await;
        assert_eq!((count(&prompt), notices.len()), (2, 0));
        assert_eq!(prompt[2], image_block(b"1", "image/png"));

        // +1 byte over what remains.
        let (prompt, notices) = build(
            true,
            "x",
            &[named(&almost, "almost"), named(&two, "two")],
            stub(true, true),
        )
        .await;
        assert_eq!(
            (count(&prompt), notices),
            (
                1,
                vec![
                    "Could not attach image two: Attachment exceeds the remaining image budget"
                        .to_owned()
                ]
            )
        );

        // 0 remaining: even an empty or missing file is refused before it is opened.
        let (prompt, notices) = build(
            true,
            "x",
            &[
                named(&mib50, "full"),
                named(&empty, "empty"),
                named(&missing, "missing"),
            ],
            stub(true, true),
        )
        .await;
        assert_eq!(count(&prompt), 1);
        assert_eq!(
            notices,
            vec![
                "Could not attach image empty: Attachment exceeds the remaining image budget"
                    .to_owned(),
                "Could not attach image missing: Attachment exceeds the remaining image budget"
                    .to_owned(),
            ]
        );
        // The upload-directory check still comes first.
        let (_, notices) = build(
            true,
            "x",
            &[named(&mib50, "full"), named(&one, "one")],
            stub(false, true),
        )
        .await;
        assert_eq!(
            notices,
            vec![
                "Could not attach image full: invalid upload path".to_owned(),
                "Could not attach image one: invalid upload path".to_owned(),
            ]
        );
        assert_eq!(
            read_bounded_attachment_file(Path::new(&one), 0, |_, _| true),
            Err(BUDGET_EXCEEDED.to_owned())
        );
        assert_eq!(
            read_bounded_attachment_file(Path::new(&empty), 1, |_, _| true),
            Ok(vec![])
        );
    }
}
