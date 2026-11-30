import sys
import time


def find_button(node, name, showing):
    if (
        node.name == name
        and node.getRoleName() == "button"
        and node.getState().contains(showing)
    ):
        return node
    for child in node:
        button = find_button(child, name, showing)
        if button is not None:
            return button
    return None


def click_button(desktop, application, name, showing):
    for app in desktop:
        if app.name != application:
            continue
        button = find_button(app, name, showing)
        if button is None:
            continue
        action = button.queryAction()
        for index in range(action.nActions):
            if action.getName(index) in ("press", "click"):
                return action.doAction(index)
    return False


def main():
    import pyatspi

    application, name = sys.argv[1:]
    desktop = pyatspi.Registry.getDesktop(0)
    for _ in range(60):
        if click_button(desktop, application, name, pyatspi.STATE_SHOWING):
            return
        time.sleep(1)
    raise SystemExit(f"Could not activate {name!r} in {application}")


if __name__ == "__main__":
    main()
