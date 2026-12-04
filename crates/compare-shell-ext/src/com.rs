//! `IExplorerCommand` handlers and the DLL entry points used by the package COM surrogate.

use crate::logic::{self, Verb, Visibility};
use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use windows::core::{
  implement, w, Error, Interface, Ref, Result, BOOL, GUID, HRESULT, PCWSTR, PWSTR,
};
use windows::Win32::Foundation::{
  CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, E_FAIL, E_NOTIMPL, E_POINTER, HMODULE, S_FALSE,
  S_OK,
};
use windows::Win32::System::Com::{CoTaskMemFree, IBindCtx, IClassFactory, IClassFactory_Impl};
use windows::Win32::System::LibraryLoader::{
  GetModuleFileNameW, GetModuleHandleExW, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
  GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
};
use windows::Win32::System::Registry::{
  RegCloseKey, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ,
  RRF_RT_REG_SZ,
};
use windows::Win32::UI::Shell::{
  IEnumExplorerCommand, IExplorerCommand, IExplorerCommand_Impl, IShellItemArray, SHStrDupW,
  ECF_DEFAULT, ECS_ENABLED, ECS_HIDDEN, SIGDN_FILESYSPATH,
};
use windows::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};

static LIVE_OBJECTS: AtomicUsize = AtomicUsize::new(0);

/// Where a command reads its inputs. Production uses the real registry and roaming profile;
/// tests substitute fixtures so they never depend on the developer's own opt-in.
#[derive(Clone)]
pub(crate) struct Environment {
  pub opted_in: fn() -> bool,
  pub config_directory: fn() -> Option<PathBuf>,
  pub launch: fn(Verb, &str) -> Result<()>,
}

impl Environment {
  pub(crate) fn system() -> Self {
    Self {
      opted_in: registry_opted_in,
      config_directory: roaming_config_directory,
      launch: launch_application,
    }
  }
}

/// The modern menu exists only on Windows 11 (build 22000+). On Windows 10 a packaged verb would
/// appear in the classic menu beside the static verbs, so the handler stays hidden there.
fn windows_11_or_later() -> bool {
  let mut value = [0u16; 16];
  let mut bytes = std::mem::size_of_val(&value) as u32;
  // SAFETY: the buffer and its byte length describe the same writable memory.
  let status = unsafe {
    RegGetValueW(
      HKEY_LOCAL_MACHINE,
      w!(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion"),
      w!("CurrentBuildNumber"),
      RRF_RT_REG_SZ,
      None,
      Some(value.as_mut_ptr().cast()),
      Some(&mut bytes),
    )
  };
  if status.is_err() {
    return false;
  }
  let length = value
    .iter()
    .position(|unit| *unit == 0)
    .unwrap_or(value.len());
  String::from_utf16_lossy(&value[..length])
    .parse::<u32>()
    .is_ok_and(|build| build >= logic::MODERN_MENU_MIN_BUILD)
}

fn registry_opted_in() -> bool {
  if !windows_11_or_later() {
    return false;
  }
  let mut key = HKEY::default();
  let name: Vec<u16> = logic::OPT_IN_KEY
    .encode_utf16()
    .chain(std::iter::once(0))
    .collect();
  // SAFETY: `name` is NUL-terminated and `key` is a valid out pointer.
  let status = unsafe {
    RegOpenKeyExW(
      HKEY_CURRENT_USER,
      PCWSTR(name.as_ptr()),
      Some(0),
      KEY_READ,
      &mut key,
    )
  };
  if status.is_ok() {
    // SAFETY: the key was opened above.
    let _ = unsafe { RegCloseKey(key) };
    true
  } else {
    false
  }
}

fn roaming_config_directory() -> Option<PathBuf> {
  std::env::var_os("APPDATA").map(|roaming| logic::config_directory(&PathBuf::from(roaming)))
}

fn module_directory() -> Option<PathBuf> {
  let mut module = HMODULE::default();
  // SAFETY: the address belongs to this DLL, and the unchanged-refcount flag takes no reference.
  unsafe {
    GetModuleHandleExW(
      GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
      PCWSTR(module_directory as *const () as *const u16),
      &mut module,
    )
    .ok()?;
  }
  let mut buffer = vec![0u16; 4096];
  // SAFETY: `buffer` is writable for its full length.
  let length = unsafe { GetModuleFileNameW(Some(module), &mut buffer) } as usize;
  if length == 0 || length >= buffer.len() {
    return None;
  }
  let dll = PathBuf::from(String::from_utf16_lossy(&buffer[..length]));
  dll.parent().map(PathBuf::from)
}

fn launch_application(verb: Verb, path: &str) -> Result<()> {
  let executable = module_directory()
    .map(|directory| directory.join(logic::APP_EXECUTABLE))
    .filter(|candidate| candidate.is_file())
    .ok_or_else(|| Error::from(E_FAIL))?;
  // Explorer grants foreground rights to this process; share them so the running window can
  // raise itself when the secondary launch hands its request over.
  // SAFETY: plain Win32 call with a documented sentinel value.
  let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
  std::process::Command::new(executable)
    .args(logic::launch_arguments(verb, path))
    .spawn()
    .map(|_| ())
    .map_err(|_| Error::from(E_FAIL))
}

struct Clicked {
  path: String,
  directory: bool,
  count: usize,
}

fn clicked_item(items: Option<&IShellItemArray>) -> Option<Clicked> {
  let items = items?;
  // SAFETY: `items` is a live shell item array supplied by Explorer.
  let count = unsafe { items.GetCount().ok()? } as usize;
  if count == 0 {
    return None;
  }
  // SAFETY: index 0 exists because the count is nonzero.
  let item = unsafe { items.GetItemAt(0).ok()? };
  // SAFETY: the returned string is allocated by the shell and freed below.
  let name = unsafe { item.GetDisplayName(SIGDN_FILESYSPATH).ok()? };
  // SAFETY: `name` is a valid NUL-terminated wide string until it is freed.
  let path = unsafe { name.to_string().ok() };
  // SAFETY: the shell allocated this string with CoTaskMemAlloc.
  unsafe { CoTaskMemFree(Some(name.0 as *const c_void)) };
  let path = path?;
  let directory = std::fs::metadata(&path).ok()?.is_dir();
  Some(Clicked {
    path,
    directory,
    count,
  })
}

#[implement(IExplorerCommand)]
pub(crate) struct Command {
  verb: Verb,
  environment: Environment,
}

impl Command {
  pub(crate) fn new(verb: Verb, environment: Environment) -> Self {
    LIVE_OBJECTS.fetch_add(1, Ordering::SeqCst);
    Self { verb, environment }
  }

  fn selection(&self) -> Option<logic::Selection> {
    (self.environment.config_directory)().and_then(|directory| logic::read_selection(&directory))
  }
}

impl Drop for Command {
  fn drop(&mut self) {
    LIVE_OBJECTS.fetch_sub(1, Ordering::SeqCst);
  }
}

#[allow(non_snake_case)]
impl IExplorerCommand_Impl for Command_Impl {
  fn GetTitle(&self, items: Ref<'_, IShellItemArray>) -> Result<PWSTR> {
    let clicked = clicked_item(items.as_ref());
    let text = logic::title(
      self.verb,
      clicked.as_ref().is_some_and(|item| item.directory),
      self.selection().as_ref(),
    );
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `wide` is NUL-terminated; the shell frees the duplicate.
    unsafe { SHStrDupW(PCWSTR(wide.as_ptr())) }
  }

  fn GetIcon(&self, _items: Ref<'_, IShellItemArray>) -> Result<PWSTR> {
    let executable = module_directory()
      .map(|directory| directory.join(logic::APP_EXECUTABLE))
      .ok_or_else(|| Error::from(E_FAIL))?;
    let value = format!("{},0", executable.display());
    let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `wide` is NUL-terminated; the shell frees the duplicate.
    unsafe { SHStrDupW(PCWSTR(wide.as_ptr())) }
  }

  fn GetToolTip(&self, _items: Ref<'_, IShellItemArray>) -> Result<PWSTR> {
    Err(E_NOTIMPL.into())
  }

  fn GetCanonicalName(&self) -> Result<GUID> {
    GUID::try_from(self.verb.clsid())
  }

  fn GetState(&self, items: Ref<'_, IShellItemArray>, _ok_to_be_slow: BOOL) -> Result<u32> {
    let clicked = clicked_item(items.as_ref());
    let selection = self.selection();
    let visibility = match &clicked {
      Some(item) => logic::visibility(
        self.verb,
        item.count,
        item.directory,
        (self.environment.opted_in)(),
        selection.as_ref(),
      ),
      None => Visibility::Hidden,
    };
    Ok(match visibility {
      Visibility::Enabled => ECS_ENABLED.0 as u32,
      Visibility::Hidden => ECS_HIDDEN.0 as u32,
    })
  }

  fn Invoke(&self, items: Ref<'_, IShellItemArray>, _bind: Ref<'_, IBindCtx>) -> Result<()> {
    let clicked = clicked_item(items.as_ref()).ok_or_else(|| Error::from(E_FAIL))?;
    if clicked.count != 1 || !(self.environment.opted_in)() {
      return Err(E_FAIL.into());
    }
    (self.environment.launch)(self.verb, &clicked.path)
  }

  fn GetFlags(&self) -> Result<u32> {
    Ok(ECF_DEFAULT.0 as u32)
  }

  fn EnumSubCommands(&self) -> Result<IEnumExplorerCommand> {
    Err(E_NOTIMPL.into())
  }
}

#[implement(IClassFactory)]
struct Factory {
  verb: Verb,
}

impl Factory {
  fn new(verb: Verb) -> Self {
    LIVE_OBJECTS.fetch_add(1, Ordering::SeqCst);
    Self { verb }
  }
}

impl Drop for Factory {
  fn drop(&mut self) {
    LIVE_OBJECTS.fetch_sub(1, Ordering::SeqCst);
  }
}

#[allow(non_snake_case)]
impl IClassFactory_Impl for Factory_Impl {
  fn CreateInstance(
    &self,
    outer: Ref<'_, windows::core::IUnknown>,
    iid: *const GUID,
    object: *mut *mut c_void,
  ) -> Result<()> {
    if outer.is_some() {
      return Err(CLASS_E_NOAGGREGATION.into());
    }
    let command: IExplorerCommand = Command::new(self.verb, Environment::system()).into();
    // SAFETY: COM supplies valid interface-id and out pointers.
    unsafe { command.query(iid, object).ok() }
  }

  fn LockServer(&self, _lock: BOOL) -> Result<()> {
    Ok(())
  }
}

/// COM entry point: returns the class factory for one of the two command CLSIDs.
///
/// # Safety
/// Called by COM with valid pointers.
#[no_mangle]
pub unsafe extern "system" fn DllGetClassObject(
  class: *const GUID,
  iid: *const GUID,
  object: *mut *mut c_void,
) -> HRESULT {
  if class.is_null() || iid.is_null() || object.is_null() {
    return E_POINTER;
  }
  // SAFETY: checked non-null above.
  unsafe { *object = std::ptr::null_mut() };
  // SAFETY: checked non-null above.
  let class = unsafe { *class };
  let verb = [Verb::Select, Verb::Compare]
    .into_iter()
    .find(|verb| GUID::try_from(verb.clsid()).is_ok_and(|id| id == class));
  let Some(verb) = verb else {
    return CLASS_E_CLASSNOTAVAILABLE;
  };
  let factory: IClassFactory = Factory::new(verb).into();
  // SAFETY: valid interface-id and out pointers as above.
  unsafe { factory.query(iid, object) }
}

/// COM entry point: the DLL can unload once no handler or factory is alive.
#[no_mangle]
pub extern "system" fn DllCanUnloadNow() -> HRESULT {
  if LIVE_OBJECTS.load(Ordering::SeqCst) == 0 {
    S_OK
  } else {
    S_FALSE
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::Mutex;
  use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
  use windows::Win32::UI::Shell::{
    IShellItem, SHCreateItemFromParsingName, SHCreateShellItemArrayFromShellItem,
  };

  static LAUNCHES: Mutex<Vec<(Verb, String)>> = Mutex::new(Vec::new());
  static CONFIG: Mutex<Option<PathBuf>> = Mutex::new(None);
  static OPTED_IN: Mutex<bool> = Mutex::new(true);
  static SERIAL: Mutex<()> = Mutex::new(());

  fn fixture_environment() -> Environment {
    Environment {
      opted_in: || *OPTED_IN.lock().unwrap(),
      config_directory: || CONFIG.lock().unwrap().clone(),
      launch: |verb, path| {
        LAUNCHES.lock().unwrap().push((verb, path.into()));
        Ok(())
      },
    }
  }

  fn array(path: &std::path::Path) -> IShellItemArray {
    let wide: Vec<u16> = path
      .display()
      .to_string()
      .encode_utf16()
      .chain(std::iter::once(0))
      .collect();
    // SAFETY: `wide` is NUL-terminated; COM is initialized by the caller.
    unsafe {
      let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None).unwrap();
      SHCreateShellItemArrayFromShellItem(&item).unwrap()
    }
  }

  fn state(command: &IExplorerCommand, items: &IShellItemArray) -> i32 {
    // SAFETY: valid interface and array.
    unsafe { command.GetState(items, false).unwrap() as i32 }
  }

  fn title(command: &IExplorerCommand, items: &IShellItemArray) -> String {
    // SAFETY: the shell-allocated string is read and then freed.
    unsafe {
      let text = command.GetTitle(items).unwrap();
      let value = text.to_string().unwrap();
      CoTaskMemFree(Some(text.0 as *const c_void));
      value
    }
  }

  #[test]
  fn handlers_follow_opt_in_selection_and_launch_through_com() {
    let _serial = SERIAL.lock().unwrap();
    // SAFETY: balanced with CoUninitialize below.
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().unwrap() };
    let root = tempfile::tempdir().unwrap();
    let left = root.path().join("left & one.txt");
    let right = root.path().join("right.txt");
    let folder = root.path().join("folder");
    std::fs::write(&left, "l").unwrap();
    std::fs::write(&right, "r").unwrap();
    std::fs::create_dir(&folder).unwrap();
    let config = root.path().join("config");
    std::fs::create_dir(&config).unwrap();
    *CONFIG.lock().unwrap() = Some(config.clone());
    *OPTED_IN.lock().unwrap() = false;
    LAUNCHES.lock().unwrap().clear();

    let select: IExplorerCommand = Command::new(Verb::Select, fixture_environment()).into();
    let compare: IExplorerCommand = Command::new(Verb::Compare, fixture_environment()).into();
    let (file_items, folder_items) = (array(&right), array(&folder));

    // Hidden until the user opts in through the application.
    assert_eq!(state(&select, &file_items), ECS_HIDDEN.0);
    assert_eq!(state(&compare, &file_items), ECS_HIDDEN.0);
    // SAFETY: valid interface and array.
    assert!(unsafe { select.Invoke(&file_items, None) }.is_err());

    *OPTED_IN.lock().unwrap() = true;
    assert_eq!(state(&select, &file_items), ECS_ENABLED.0);
    assert_eq!(state(&compare, &file_items), ECS_HIDDEN.0);
    assert_eq!(
      title(&select, &file_items),
      "Select as left file for compare"
    );
    assert_eq!(
      title(&select, &folder_items),
      "Select as left folder for compare"
    );

    std::fs::write(
      config.join("shell-selection.json"),
      serde_json::to_string(&left.display().to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(state(&compare, &file_items), ECS_ENABLED.0);
    assert_eq!(state(&compare, &folder_items), ECS_HIDDEN.0);
    assert_eq!(title(&compare, &file_items), "Compare to left && one.txt");

    // SAFETY: valid interface and array.
    unsafe { select.Invoke(&file_items, None).unwrap() };
    // SAFETY: valid interface and array.
    unsafe { compare.Invoke(&file_items, None).unwrap() };
    let launches: Vec<_> = LAUNCHES
      .lock()
      .unwrap()
      .iter()
      .map(|(verb, path)| (*verb, std::fs::canonicalize(path).unwrap()))
      .collect();
    let expected = std::fs::canonicalize(&right).unwrap();
    assert_eq!(
      launches,
      vec![(Verb::Select, expected.clone()), (Verb::Compare, expected)]
    );
    // SAFETY: valid interface.
    unsafe {
      assert_eq!(
        select.GetCanonicalName().unwrap(),
        GUID::try_from(logic::SELECT_CLSID).unwrap()
      );
      assert_eq!(compare.GetFlags().unwrap(), ECF_DEFAULT.0 as u32);
      assert!(compare.GetToolTip(&file_items).is_err());
      assert!(compare.EnumSubCommands().is_err());
    }
    drop((select, compare, file_items, folder_items));
    // SAFETY: matches the initialization above.
    unsafe { CoUninitialize() };
  }

  #[test]
  fn class_factory_serves_both_commands_and_rejects_unknown_classes() {
    let _serial = SERIAL.lock().unwrap();
    for verb in [Verb::Select, Verb::Compare] {
      let class = GUID::try_from(verb.clsid()).unwrap();
      let mut factory: *mut c_void = std::ptr::null_mut();
      // SAFETY: valid GUID and out pointers.
      let result = unsafe { DllGetClassObject(&class, &IClassFactory::IID, &mut factory) };
      assert_eq!(result, S_OK);
      // SAFETY: ownership of the returned interface pointer moves into `factory`.
      let factory = unsafe { IClassFactory::from_raw(factory) };
      // SAFETY: valid factory; no aggregation.
      let command: IExplorerCommand = unsafe { factory.CreateInstance(None).unwrap() };
      // SAFETY: valid interface.
      assert_eq!(
        unsafe { command.GetCanonicalName().unwrap() },
        class,
        "{verb:?}"
      );
    }
    let unknown = GUID::from_u128(0x1234);
    let mut object: *mut c_void = std::ptr::null_mut();
    // SAFETY: valid GUID and out pointers.
    let result = unsafe { DllGetClassObject(&unknown, &IClassFactory::IID, &mut object) };
    assert_eq!(result, CLASS_E_CLASSNOTAVAILABLE);
    assert!(object.is_null());
    assert_eq!(
      // SAFETY: null pointers are rejected.
      unsafe { DllGetClassObject(std::ptr::null(), &IClassFactory::IID, &mut object) },
      E_POINTER
    );
  }

  #[test]
  fn the_real_environment_resolves_the_packaged_application() {
    let environment = Environment::system();
    let _ = (environment.opted_in)();
    let config = (environment.config_directory)();
    assert!(config.is_none_or(|path| path.ends_with(logic::APP_IDENTIFIER)));
  }
}
