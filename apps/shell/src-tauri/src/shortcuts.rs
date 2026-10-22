//! Global shortcut routing. The plugin callback reduces to `route`, which is pure so CI never
//! registers a real hotkey. The watchdog keeps its own kill chord; the shell's kill chord is a second path.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    CommandBar,
    PushToTalk,
    KillSwitch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Pressed,
    Released,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    ToggleCommandBar,
    /// Forwarded to the UI as `press` / `release`.
    PushToTalk(Phase),
    KillSwitch,
}

/// Chords. Kept different from the watchdog's `ctrl+alt+shift+period` so both can register.
pub const COMMAND_BAR_CHORD: &str = "CommandOrControl+Shift+Space";
pub const PUSH_TO_TALK_CHORD: &str = "Control+Alt+Space";
pub const KILL_SWITCH_CHORD: &str = "Control+Alt+Shift+Backspace";

/// Stateless part: which role does what on which phase. The bar and the kill switch act on press only,
/// so releasing them does nothing (a release must never toggle the window back).
pub fn route(role: Role, phase: Phase) -> Option<Action> {
    match (role, phase) {
        (Role::CommandBar, Phase::Pressed) => Some(Action::ToggleCommandBar),
        (Role::KillSwitch, Phase::Pressed) => Some(Action::KillSwitch),
        (Role::PushToTalk, phase) => Some(Action::PushToTalk(phase)),
        _ => None,
    }
}

/// Key repeat sends repeated presses; the UI must see exactly one press and one release.
#[derive(Default)]
pub struct PttGate {
    down: bool,
}

impl PttGate {
    pub fn filter(&mut self, phase: Phase) -> Option<Phase> {
        match (phase, self.down) {
            (Phase::Pressed, false) => {
                self.down = true;
                Some(phase)
            }
            (Phase::Released, true) => {
                self.down = false;
                Some(phase)
            }
            _ => None,
        }
    }
}

pub fn ptt_event_payload(phase: Phase) -> &'static str {
    match phase {
        Phase::Pressed => "press",
        Phase::Released => "release",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_to_talk_forwards_press_and_release() {
        assert_eq!(
            route(Role::PushToTalk, Phase::Pressed),
            Some(Action::PushToTalk(Phase::Pressed))
        );
        assert_eq!(
            route(Role::PushToTalk, Phase::Released),
            Some(Action::PushToTalk(Phase::Released))
        );
        assert_eq!(ptt_event_payload(Phase::Pressed), "press");
        assert_eq!(ptt_event_payload(Phase::Released), "release");
    }

    #[test]
    fn command_bar_toggles_on_press_only() {
        assert_eq!(
            route(Role::CommandBar, Phase::Pressed),
            Some(Action::ToggleCommandBar)
        );
        assert_eq!(route(Role::CommandBar, Phase::Released), None);
    }

    #[test]
    fn kill_switch_fires_on_press_only() {
        assert_eq!(
            route(Role::KillSwitch, Phase::Pressed),
            Some(Action::KillSwitch)
        );
        assert_eq!(route(Role::KillSwitch, Phase::Released), None);
    }

    #[test]
    fn key_repeat_yields_one_press_and_one_release() {
        let mut gate = PttGate::default();
        assert_eq!(gate.filter(Phase::Released), None);
        assert_eq!(gate.filter(Phase::Pressed), Some(Phase::Pressed));
        assert_eq!(gate.filter(Phase::Pressed), None);
        assert_eq!(gate.filter(Phase::Released), Some(Phase::Released));
        assert_eq!(gate.filter(Phase::Released), None);
    }
}
