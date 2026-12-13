fn main() {
    println!("cargo:rerun-if-changed=assets/rx.ico");

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let icon = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/rx.ico");
        let mut res = winresource::WindowsResource::new();
        res.set_icon(icon.to_str().expect("icon path is valid UTF-8"));
        res.set("ProductName", "XRplorer");
        res.set(
            "FileDescription",
            "XRplorer - fast dual-pane file manager",
        );
        res.set("OriginalFilename", "rx-app.exe");
        res.set("LegalCopyright", "MIT");
        if let Err(e) = res.compile() {
            println!("cargo:warning=Windows resource compilation failed: {e}");
        }
    }
}
