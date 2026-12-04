//! Portable decisions shared by the COM handlers and their tests.

use std::path::{Path, PathBuf};

/// Tauri application identifier; names the roaming configuration directory that holds the
/// selected-left path written by the application.
pub const APP_IDENTIFIER: &str = "org.themavenlab.justcompare";
/// Packaged executable name, next to the handler DLL in the package root.
pub const APP_EXECUTABLE: &str = "Just Compare.exe";
/// Handler DLL name in the package root; the manifest `Path` must match.
pub const HANDLER_DLL: &str = "JustCompareShell.dll";
/// CLSID of the "select as left" command; must match the package manifest.
pub const SELECT_CLSID: &str = "5CAF9411-BF39-4598-B0B7-32417250F45A";
/// CLSID of the "compare to" command; must match the package manifest.
pub const COMPARE_CLSID: &str = "484A93DE-4FB4-4BC9-91C5-2210B980BB3A";
/// Registry key (under HKCU) that the in-app opt-in creates; the modern commands stay hidden
/// until it exists, so a single user choice controls both menus.
pub const OPT_IN_KEY: &str = r"Software\Classes\*\shell\JustCompare.select";

/// First Windows build with the modern context menu (Windows 11).
pub const MODERN_MENU_MIN_BUILD: u32 = 22000;

const MAX_SELECTION_BYTES: u64 = 128 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verb {
  Select,
  Compare,
}

impl Verb {
  pub fn clsid(self) -> &'static str {
    match self {
      Verb::Select => SELECT_CLSID,
      Verb::Compare => COMPARE_CLSID,
    }
  }

  pub fn command(self) -> &'static str {
    match self {
      Verb::Select => "shell-select",
      Verb::Compare => "shell-compare",
    }
  }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selection {
  pub path: String,
  pub directory: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Visibility {
  Enabled,
  Hidden,
}

pub fn config_directory(roaming_app_data: &Path) -> PathBuf {
  roaming_app_data.join(APP_IDENTIFIER)
}

/// Reads the left item saved by the application. Any problem hides the compare command rather
/// than guessing, and a path that no longer exists is treated as cleared.
pub fn read_selection(config: &Path) -> Option<Selection> {
  let file = config.join("shell-selection.json");
  let metadata = std::fs::metadata(&file).ok()?;
  if !metadata.is_file() || metadata.len() > MAX_SELECTION_BYTES {
    return None;
  }
  let path: String = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
  let target = std::fs::metadata(&path).ok()?;
  (target.is_dir() || target.is_file()).then_some(Selection {
    path,
    directory: target.is_dir(),
  })
}

pub fn visibility(
  verb: Verb,
  item_count: usize,
  clicked_directory: bool,
  opted_in: bool,
  selection: Option<&Selection>,
) -> Visibility {
  if !opted_in || item_count != 1 {
    return Visibility::Hidden;
  }
  match verb {
    Verb::Select => Visibility::Enabled,
    Verb::Compare => match selection {
      Some(selected) if selected.directory == clicked_directory => Visibility::Enabled,
      _ => Visibility::Hidden,
    },
  }
}

pub fn title(verb: Verb, clicked_directory: bool, selection: Option<&Selection>) -> String {
  match verb {
    Verb::Select => format!(
      "Select as left {} for compare",
      if clicked_directory { "folder" } else { "file" }
    ),
    Verb::Compare => {
      let name = selection
        .map(|selected| {
          Path::new(&selected.path).file_name().map_or_else(
            || selected.path.clone(),
            |n| n.to_string_lossy().into_owned(),
          )
        })
        .unwrap_or_else(|| "selected item".into());
      // An ampersand would otherwise become a menu accelerator.
      format!("Compare to {}", name.replace('&', "&&"))
    }
  }
}

pub fn launch_arguments(verb: Verb, path: &str) -> [String; 2] {
  [verb.command().into(), path.into()]
}

#[cfg(test)]
mod tests {
  use super::*;

  fn selection(directory: bool) -> Selection {
    Selection {
      path: r"C:\work\left & café.txt".into(),
      directory,
    }
  }

  #[test]
  fn commands_stay_hidden_until_opted_in_and_for_multiple_items() {
    for verb in [Verb::Select, Verb::Compare] {
      assert_eq!(
        visibility(verb, 1, false, false, Some(&selection(false))),
        Visibility::Hidden
      );
      assert_eq!(
        visibility(verb, 2, false, true, Some(&selection(false))),
        Visibility::Hidden
      );
      assert_eq!(
        visibility(verb, 0, false, true, Some(&selection(false))),
        Visibility::Hidden
      );
    }
  }

  #[test]
  fn compare_requires_a_left_item_of_the_same_kind() {
    assert_eq!(
      visibility(Verb::Select, 1, true, true, None),
      Visibility::Enabled
    );
    assert_eq!(
      visibility(Verb::Compare, 1, false, true, None),
      Visibility::Hidden
    );
    assert_eq!(
      visibility(Verb::Compare, 1, false, true, Some(&selection(false))),
      Visibility::Enabled
    );
    assert_eq!(
      visibility(Verb::Compare, 1, true, true, Some(&selection(false))),
      Visibility::Hidden
    );
    assert_eq!(
      visibility(Verb::Compare, 1, false, true, Some(&selection(true))),
      Visibility::Hidden
    );
  }

  #[test]
  fn titles_match_the_classic_menu_and_escape_accelerators() {
    assert_eq!(
      title(Verb::Select, false, None),
      "Select as left file for compare"
    );
    assert_eq!(
      title(Verb::Select, true, None),
      "Select as left folder for compare"
    );
    assert_eq!(
      title(Verb::Compare, false, Some(&selection(false))),
      "Compare to left && café.txt"
    );
    assert_eq!(
      title(Verb::Compare, false, None),
      "Compare to selected item"
    );
  }

  #[test]
  fn arguments_reuse_the_shell_protocol_without_a_command_shell() {
    assert_eq!(
      launch_arguments(Verb::Select, r"C:\a b\c.txt"),
      ["shell-select", r"C:\a b\c.txt"]
    );
    assert_eq!(
      launch_arguments(Verb::Compare, r"C:\x"),
      ["shell-compare", r"C:\x"]
    );
  }

  #[test]
  fn selection_is_read_from_the_application_file_and_fails_closed() {
    let root = tempfile::tempdir().unwrap();
    let config = config_directory(root.path());
    std::fs::create_dir_all(&config).unwrap();
    assert!(read_selection(&config).is_none());

    let file = root.path().join("left.txt");
    std::fs::write(&file, "x").unwrap();
    let write = |value: &str| std::fs::write(config.join("shell-selection.json"), value).unwrap();
    write(&serde_json::to_string(&file.display().to_string()).unwrap());
    assert_eq!(
      read_selection(&config),
      Some(Selection {
        path: file.display().to_string(),
        directory: false
      })
    );

    write(&serde_json::to_string(&root.path().display().to_string()).unwrap());
    assert!(read_selection(&config).unwrap().directory);

    write("not json");
    assert!(read_selection(&config).is_none());
    write(r#""C:\\definitely\\missing\\path""#);
    assert!(read_selection(&config).is_none());
    write(&format!("\"{}\"", "x".repeat(200_000)));
    assert!(read_selection(&config).is_none());
  }

  #[test]
  fn constants_match_the_application_and_manifest_identity() {
    let config = std::fs::read_to_string(
      Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/desktop/src-tauri/tauri.conf.json"),
    )
    .unwrap();
    let config: serde_json::Value = serde_json::from_str(&config).unwrap();
    assert_eq!(config["identifier"], APP_IDENTIFIER);
    assert_eq!(
      APP_EXECUTABLE,
      format!("{}.exe", config["productName"].as_str().unwrap())
    );
    assert_ne!(SELECT_CLSID, COMPARE_CLSID);
  }
}
