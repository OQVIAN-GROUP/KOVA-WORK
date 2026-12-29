use serde::Serialize;

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const UPDATER_ENDPOINT: &str =
    "https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/latest/download/latest.json";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub configured: bool,
    pub update_available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
}

pub(crate) fn is_updater_pubkey_configured(pubkey: Option<&str>) -> bool {
    let Some(raw) = pubkey else {
        return false;
    };
    let trimmed = raw.trim();
    !trimmed.is_empty() && !trimmed.starts_with("REPLACE_")
}

pub(crate) fn configured_updater_pubkey() -> Option<String> {
    if let Some(env_key) = option_env!("KOVA_UPDATER_PUBKEY") {
        if is_updater_pubkey_configured(Some(env_key)) {
            return Some(env_key.trim().to_string());
        }
    }
    let conf: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).ok()?;
    let conf_key = conf["plugins"]["updater"]["pubkey"].as_str()?;
    is_updater_pubkey_configured(Some(conf_key)).then(|| conf_key.trim().to_string())
}

#[cfg(desktop)]
fn check_appimage_writable() -> Result<(), String> {
    if let Ok(appimage) = std::env::var("APPIMAGE") {
        let p = std::path::Path::new(&appimage);
        if let Some(parent) = p.parent() {
            let meta = std::fs::metadata(parent)
                .map_err(|e| format!("APPIMAGE directory not accessible ({}): {e}", parent.display()))?;
            if meta.permissions().readonly() {
                return Err(format!(
                    "APPIMAGE directory is read-only ({}); move the AppImage to a writable folder to auto-update.",
                    parent.display()
                ));
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn app_check_update(app: tauri::AppHandle) -> Result<UpdateCheckResult, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let Some(pubkey) = configured_updater_pubkey().filter(|k| is_updater_pubkey_configured(Some(k)))
    else {
        return Ok(UpdateCheckResult {
            configured: false,
            update_available: false,
            current_version,
            latest_version: None,
            notes: Some("Auto-updater signing public key not configured yet.".into()),
            pub_date: None,
        });
    };

    #[cfg(desktop)]
    {
        use tauri_plugin_updater::UpdaterExt;
        let endpoint = UPDATER_ENDPOINT
            .parse::<tauri::Url>()
            .map_err(|e| format!("Invalid updater endpoint: {e}"))?;
        let updater = app
            .updater_builder()
            .pubkey(pubkey)
            .timeout(std::time::Duration::from_secs(30))
            .endpoints(vec![endpoint])
            .map_err(|e| format!("Failed configuring updater: {e}"))?
            .build()
            .map_err(|e| format!("Failed building updater: {e}"))?;
        match updater
            .check()
            .await
            .map_err(|e| format!("Update check failed: {e}"))?
        {
            Some(update) => Ok(UpdateCheckResult {
                configured: true,
                update_available: true,
                current_version,
                latest_version: Some(update.version),
                notes: update.body,
                pub_date: update.date.map(|d| d.to_string()),
            }),
            None => Ok(UpdateCheckResult {
                configured: true,
                update_available: false,
                current_version,
                latest_version: None,
                notes: None,
                pub_date: None,
            }),
        }
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, pubkey);
        Ok(UpdateCheckResult {
            configured: false,
            update_available: false,
            current_version,
            latest_version: None,
            notes: None,
            pub_date: None,
        })
    }
}

#[tauri::command]
pub async fn app_install_update(app: tauri::AppHandle) -> Result<bool, String> {
    let Some(pubkey) = configured_updater_pubkey().filter(|k| is_updater_pubkey_configured(Some(k)))
    else {
        return Err("Auto-updater signing public key not configured yet.".into());
    };

    #[cfg(desktop)]
    {
        use tauri_plugin_updater::UpdaterExt;
        check_appimage_writable()?;
        let endpoint = UPDATER_ENDPOINT
            .parse::<tauri::Url>()
            .map_err(|e| format!("Invalid updater endpoint: {e}"))?;
        let updater = app
            .updater_builder()
            .pubkey(pubkey)
            .timeout(std::time::Duration::from_secs(30))
            .endpoints(vec![endpoint])
            .map_err(|e| format!("Failed configuring updater: {e}"))?
            .build()
            .map_err(|e| format!("Failed building updater: {e}"))?;
        let Some(update) = updater
            .check()
            .await
            .map_err(|e| format!("Update check failed: {e}"))?
        else {
            return Ok(false);
        };
        use tauri::Emitter;
        let app_progress = app.clone();
        let mut downloaded: u64 = 0;
        update
            .download_and_install(
                move |chunk_length, content_length| {
                    downloaded = downloaded.saturating_add(chunk_length as u64);
                    let _ = app_progress.emit(
                        "updater:progress",
                        serde_json::json!({
                            "downloaded": downloaded,
                            "total": content_length,
                        }),
                    );
                },
                || {},
            )
            .await
            .map_err(|e| format!("Update install failed: {e}"))?;
        app.restart();
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, pubkey);
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn updater_pubkey_validation_rejects_empty_and_placeholders() {
        assert!(!is_updater_pubkey_configured(None));
        assert!(!is_updater_pubkey_configured(Some("")));
        assert!(!is_updater_pubkey_configured(Some("   ")));
        assert!(!is_updater_pubkey_configured(Some("REPLACE_WITH_PUBKEY")));
        assert!(is_updater_pubkey_configured(Some("dW50cnVzdGVkIGNvbW1lbnQ6...")));
    }

    #[test]
    fn update_check_result_serializes_camel_case() {
        let res = UpdateCheckResult {
            configured: true,
            update_available: true,
            current_version: "0.9.6".into(),
            latest_version: Some("0.9.7".into()),
            notes: Some("Fixes".into()),
            pub_date: Some("2026-12-28".into()),
        };
        let v = serde_json::to_value(&res).expect("serialize");
        assert_eq!(v["updateAvailable"], true);
        assert_eq!(v["currentVersion"], "0.9.6");
        assert_eq!(v["latestVersion"], "0.9.7");
        assert_eq!(v["pubDate"], "2026-12-28");
        assert!(v.get("update_available").is_none());
    }

    #[test]
    fn tauri_conf_has_valid_updater_plugin_config() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("parse tauri.conf.json");
        let updater = conf["plugins"]["updater"]
            .as_object()
            .expect("plugins.updater must be an object");
        assert!(updater["pubkey"].is_string());
        let endpoints = updater["endpoints"]
            .as_array()
            .expect("plugins.updater.endpoints must be an array");
        assert!(!endpoints.is_empty());
        assert!(endpoints
            .iter()
            .all(|u| u.as_str().is_some_and(|s| s.starts_with("https://"))));
        assert!(endpoints
            .iter()
            .any(|u| u.as_str() == Some(UPDATER_ENDPOINT)));
    }
}
