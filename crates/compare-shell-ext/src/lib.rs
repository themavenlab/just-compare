//! Windows 11 modern context-menu commands for Just Compare.
//!
//! The commands are `IExplorerCommand` handlers declared in the MSIX manifest and hosted by a
//! package COM surrogate, never inside Explorer. They only decide visibility and titles and
//! launch the packaged executable with the same `shell-select` / `shell-compare` arguments as
//! the classic static verbs, so selection, routing and focus behavior stay in the application.

pub mod logic;

#[cfg(windows)]
mod com;
#[cfg(windows)]
pub use com::{DllCanUnloadNow, DllGetClassObject};
