const DEBUG_MARKER: &str = "JUST_COMPARE_DEBUG_TEST_INSTANCE_V1_9F6A2C71";

#[tauri::command]
pub fn test_instance_nonce() -> Option<String> {
  std::env::var("COMPARE_TEST_NONCE")
    .ok()
    .map(|nonce| format!("{DEBUG_MARKER}:{nonce}"))
}
