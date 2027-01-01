//! 托盘图标封装。
//!
//! 用 Slint 1.19 内置的 `SystemTrayIcon`：Linux 下是 ksni（StatusNotifierItem），
//! 菜单由声明式 `Menu` 描述，右键菜单由桌面环境弹出。
//!
//! 左键/右键菜单都由桌面环境渲染：KDE 等桌面在有菜单时两键都弹原生菜单，
//! 此时不会调用 `activate`；若宿主发送了 Activate，`App` 会激活桌宠。

#[allow(unused_imports)]
use slint::{ModelRc, SharedString, ComponentHandle};

use crate::AppTray;

pub struct Tray {
    ui: AppTray,
}

impl Tray {
    /// 创建托盘组件并绑定实例列表模型（模型变化时菜单会自动重建）。
    pub fn new(instances: ModelRc<SharedString>) -> Result<Self, slint::PlatformError> {
        let ui = AppTray::new()?;
        ui.set_instances(instances);
        match crate::icon::tray_icon() {
            Some(icon) => ui.set_tray_icon(icon),
            None => eprintln!("托盘图标渲染失败（icon.svg），托盘会显示为空图标"),
        }
        Ok(Self { ui })
    }

    pub fn ui(&self) -> &AppTray {
        &self.ui
    }

    /// 注册到桌面环境；可见的托盘会一直撑住 Slint 事件循环。
    pub fn show(&self) -> Result<(), slint::PlatformError> {
        self.ui.show()
    }
}
