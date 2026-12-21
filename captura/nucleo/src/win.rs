//! Chamadas diretas ao Windows usadas pela captura.

use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_SWITCHDESKTOP, OpenInputDesktop,
};
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible,
};
use windows::core::{BOOL, PWSTR};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Foco {
    pub hwnd: isize,
    pub pid: u32,
    pub processo: String,
    pub titulo: String,
}

/// Nome do executável (minúsculo), ex.: "ms-teams.exe"
pub fn nome_processo(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut tam = buf.len() as u32;
        let r = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut tam);
        let _ = CloseHandle(h);
        r.ok()?;
        let caminho = String::from_utf16_lossy(&buf[..tam as usize]);
        caminho.rsplit('\\').next().map(|s| s.to_lowercase())
    }
}

pub fn janela_em_foco() -> Option<Foco> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() || IsIconic(hwnd).as_bool() {
            return None;
        }
        let mut buf = [0u16; 512];
        let n = GetWindowTextW(hwnd, &mut buf);
        let titulo = String::from_utf16_lossy(&buf[..n.max(0) as usize]);
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let processo = nome_processo(pid).unwrap_or_default();
        Some(Foco { hwnd: hwnd.0 as isize, pid, processo, titulo })
    }
}

pub fn hwnd(h: isize) -> HWND {
    HWND(h as *mut _)
}

pub fn retangulo(h: isize) -> Option<(i32, i32, i32, i32)> {
    unsafe {
        let mut r = RECT::default();
        GetWindowRect(hwnd(h), &mut r).ok()?;
        Some((r.left, r.top, r.right - r.left, r.bottom - r.top))
    }
}

/// Milissegundos desde a última entrada do usuário (teclado ou mouse).
pub fn ocioso_ms() -> u64 {
    unsafe {
        let mut info = LASTINPUTINFO { cbSize: size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        if !GetLastInputInfo(&mut info).as_bool() {
            return 0;
        }
        GetTickCount().wrapping_sub(info.dwTime) as u64
    }
}

pub fn seq_area_transferencia() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

/// A sessão está bloqueada quando não dá para abrir o desktop de entrada.
pub fn sessao_bloqueada() -> bool {
    unsafe {
        match OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_SWITCHDESKTOP) {
            Ok(h) => {
                let _ = CloseDesktop(h);
                false
            }
            Err(_) => true,
        }
    }
}

/// Nome amigável do app a partir do executável.
pub fn nome_app(processo: &str) -> String {
    let base = processo.trim_end_matches(".exe");
    match base {
        "ms-teams" | "teams" => "Teams".into(),
        "chrome" => "Chrome".into(),
        "msedge" => "Edge".into(),
        "firefox" => "Firefox".into(),
        "whatsapp" | "whatsapp.root" => "WhatsApp".into(),
        "zoom" => "Zoom".into(),
        "code" => "VS Code".into(),
        "excel" => "Excel".into(),
        "winword" => "Word".into(),
        "powerpnt" => "PowerPoint".into(),
        "outlook" | "olk" => "Outlook".into(),
        "explorer" => "Explorer".into(),
        "slack" => "Slack".into(),
        "discord" => "Discord".into(),
        "notepad" => "Bloco de Notas".into(),
        "windowsterminal" => "Terminal".into(),
        outro => {
            let mut c = outro.chars();
            match c.next() {
                Some(p) => p.to_uppercase().collect::<String>() + c.as_str(),
                None => String::new(),
            }
        }
    }
}

/// Retângulos das janelas visíveis (não minimizadas) deste processo: o painel, quando aberto.
pub fn janelas_proprias_visiveis() -> Vec<(i32, i32, i32, i32)> {
    unsafe extern "system" fn cada(h: HWND, l: LPARAM) -> BOOL {
        unsafe {
            let lista = &mut *(l.0 as *mut Vec<(i32, i32, i32, i32)>);
            let mut pid = 0u32;
            GetWindowThreadProcessId(h, Some(&mut pid));
            if pid == std::process::id() && IsWindowVisible(h).as_bool() && !IsIconic(h).as_bool() {
                if let Some(r) = retangulo(h.0 as isize).filter(|r| r.2 > 50 && r.3 > 50) {
                    lista.push(r);
                }
            }
            BOOL(1)
        }
    }
    let mut lista: Vec<(i32, i32, i32, i32)> = vec![];
    unsafe {
        let _ = EnumWindows(Some(cada), LPARAM(&mut lista as *mut _ as isize));
    }
    lista
}

/// O painel aberto cobre parte da janela `h`? (aí os pixels dela trariam o painel junto)
pub fn painel_sobre(h: isize) -> bool {
    let Some((x, y, w, a)) = retangulo(h) else { return false };
    janelas_proprias_visiveis().iter().any(|&(px, py, pw, pa)| px < x + w && x < px + pw && py < y + a && y < py + pa)
}

/// Corta um texto em até `max` caracteres (não bytes: nunca parte um acento ao meio).
pub fn cortar(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut c: String = s.chars().take(max.saturating_sub(1)).collect();
    c.push('…');
    c
}

#[cfg(test)]
mod testes {
    #[test]
    fn cortar_respeita_caracteres() {
        assert_eq!(super::cortar("ação", 10), "ação");
        assert_eq!(super::cortar("ãããããã", 4), "ããã…");
        assert_eq!(super::cortar("ãããããã", 4).chars().count(), 4);
    }
}
