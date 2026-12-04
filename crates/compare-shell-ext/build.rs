fn main() {
  // COM entry points are looked up by name at run time and need no import-library entry.
  if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
    for name in ["DllGetClassObject", "DllCanUnloadNow"] {
      println!("cargo:rustc-link-arg-cdylib=/EXPORT:{name},PRIVATE");
    }
  }
}
