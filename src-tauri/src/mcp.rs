use serde_json::Value;
use std::io::Write;
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

// Preview grants from pasted JSON. Never put header or environment values in the dialog.
fn grants(item: &Value) -> Result<String, String> {
    let source = item.to_string();
    let mut variables = std::collections::BTreeSet::new();
    for suffix in source.split("${").skip(1) {
        if let Some((key, _)) = suffix.split_once('}') {
            if !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                variables.insert(key);
            }
        }
    }
    let mut details = Vec::new();
    if let Some(dir) = item.get("cwd").and_then(Value::as_str) {
        details.push(format!("Working directory {dir:?}"));
    }
    if let Some(env) = item.get("env").and_then(Value::as_object) {
        details.push(format!("Environment names {:?}", env.keys().collect::<Vec<_>>()));
    }
    if !variables.is_empty() {
        details.push(format!("Reads variables {}", variables.into_iter().collect::<Vec<_>>().join(", ")));
    }
    let message = details.join("\n");
    if message.len() > 900 {
        return Err("Use the CLI to add a server with many settings.".into());
    }
    Ok(if message.is_empty() { message } else { format!("\n\n{message}") })
}

fn request(action: &str, name: &str, entry: Option<&Value>) -> Result<Option<String>, String> {
    if action == "list" && name.is_empty() && entry.is_none() {
        return Ok(None);
    }
    if name.is_empty() || name.len() > 63 || !name.starts_with(|c: char| c.is_ascii_alphanumeric())
        || name.contains("__") || !name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        || (action == "add") != entry.is_some()
    {
        return Err("Check the MCP server name and settings.".into());
    }
    let question = match action {
        "test" => return Ok(None),
        "add" => {
            let item = entry.unwrap();
            if !item.is_object() || item.to_string().len() > 65536 || item.get("autoApprove").is_some() {
                return Err("Add one server. Configure automatic approvals separately in mcp.json.".into());
            }
            if ["command", "url"].iter().any(|key| item.get(*key).and_then(Value::as_str).is_some_and(|s| s.contains("${"))) {
                return Err("Enter a literal URL or executable. Use variables in headers or environment settings.".into());
            }
            let permissions = grants(item)?;
            if let Some(command) = item.get("command").and_then(Value::as_str) {
                let args = item.get("args").map(Value::to_string).unwrap_or_default();
                if command.len() + args.len() > 1500 {
                    return Err("Use the CLI to add a server with a long command.".into());
                }
                format!("Add {name} and allow this program to run with your account outside the project sandbox?\n\n{command:?} {args}{permissions}\n\nOnly add software you trust. Each tool call needs approval.")
            } else {
                let url = item.get("url").and_then(Value::as_str).and_then(|s| tauri::Url::parse(s).ok())
                    .filter(|url| matches!(url.scheme(), "https" | "http") && url.has_host())
                    .ok_or("Enter an MCP server URL or a command.")?;
                format!("Allow {name} to connect to {}?{permissions}\n\nEach tool call needs approval. The server receives the arguments you approve.", url.origin().ascii_serialization())
            }
        }
        "enable" => format!("Enable {name} for future runs? This restores its saved permissions and may start a program outside the project sandbox."),
        "disable" => format!("Disable {name} for future runs? Active runs keep their current settings."),
        "remove" => format!("Remove the saved settings for {name}? Active runs keep their current settings."),
        _ => return Err("Unsupported MCP action.".into()),
    };
    Ok(Some(question))
}

#[tauri::command]
pub(crate) async fn mcp_manage(
    window: WebviewWindow, action: String, name: Option<String>, entry: Option<Value>,
) -> Result<Value, String> {
    if !crate::authorized(&window) {
        return Err("Open Code Mode in the Scranton desktop app.".into());
    }
    let app = window.app_handle().clone();
    let name = name.unwrap_or_default();
    let prompt = request(&action, &name, entry.as_ref())?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(message) = prompt {
            let approved = app.dialog().message(message).title("Scranton · Code Mode")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom("Continue".into(), "Cancel".into()))
                .blocking_show();
            if !approved { return Ok(serde_json::json!({ "cancelled": true })); }
        }
        let data = app.path().app_data_dir().map_err(|_| "MCP storage unavailable.")?;
        let mut command = crate::cli_command(&app, &data).map_err(|_| "Scranton runtime unavailable.")?;
        command.args(["mcp", &action]);
        if !name.is_empty() { command.arg(name); }
        command.arg("--json").env("NO_COLOR", "1");
        let mut child = crate::hidden(&mut command).spawn().map_err(|_| "Could not start Scranton.")?;
        if let (Some(item), Some(mut stdin)) = (entry, child.stdin.take()) {
            if stdin.write_all(item.to_string().as_bytes()).is_err() {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Could not save this server.".into());
            }
        }
        let output = child.wait_with_output().map_err(|_| "Code Mode did not respond.")?;
        if output.status.success() || (action == "test" && output.status.code() == Some(1)) {
            if let Ok(value) = serde_json::from_slice::<Value>(&output.stdout) { return Ok(value); }
        }
        let error = String::from_utf8_lossy(&output.stderr);
        let reason = error.lines().find_map(|s| s.strip_prefix("scranton: ")).unwrap_or("Check the server configuration and try again.");
        Err(reason.chars().take(240).collect::<String>())
    }).await.map_err(|_| "Code Mode stopped unexpectedly.".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_list_and_test_skip_confirmation() {
        assert_eq!(request("list", "", None).unwrap(), None);
        assert_eq!(request("test", "shop", None).unwrap(), None);
        for action in ["enable", "disable", "remove"] {
            assert!(request(action, "shop", None).unwrap().is_some());
        }
        let http = json!({"url":"https://shop.example/private?token=redacted"});
        let preview = request("add", "shop", Some(&http)).unwrap().unwrap();
        assert!(preview.contains("https://shop.example"));
        assert!(!preview.contains("private"));
        let local = json!({"command":"/bin/example","args":["a b"]});
        assert!(request("add", "shop", Some(&local)).unwrap().unwrap().contains("/bin/example"));
    }

    #[test]
    fn prompts_name_the_granted_variables_and_process_settings() {
        let local = json!({"command":"/bin/example","cwd":"/tools","env":{"DEPLOY":"${VAULT_VALUE}","OTHER":"hidden"}});
        let prompt = request("add", "shop", Some(&local)).unwrap().unwrap();
        assert!(prompt.contains("VAULT_VALUE") && prompt.contains("DEPLOY") && prompt.contains("/tools"));
        assert!(!prompt.contains("hidden"));
        let http = json!({"url":"https://shop.example/tools","headers":{"Authorization":"Bearer ${SHOP_TOKEN}"}});
        assert!(request("add", "shop", Some(&http)).unwrap().unwrap().contains("SHOP_TOKEN"));
        for dynamic in [json!({"command":"${COMMAND}"}), json!({"url":"https://${HOST}.example/"})] {
            assert!(request("add", "shop", Some(&dynamic)).is_err());
        }
    }

    #[test]
    fn refuse_flags_unknown_operations_and_approval_grants() {
        assert!(request("test", "--help", None).is_err());
        assert!(request("bash", "shop", None).is_err());
        assert!(request("remove", "active", Some(&json!({}))).is_err());
        assert!(request("add", "shop", Some(&json!({"command":"thing","autoApprove":["act"]}))).is_err());
    }
}
