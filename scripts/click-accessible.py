import sys
import time


def find_button(node, name, showing, prefix=False):
    label = node.name or ""
    if (
        (label == name or (prefix and label.startswith(name)))
        and node.getRoleName() in ("button", "push button")
        and node.getState().contains(showing)
    ):
        return node
    for child in node:
        button = find_button(child, name, showing, prefix)
        if button is not None:
            return button
    return None


def click_button(desktop, application, name, showing, description=False, check=False):
    for app in desktop:
        if app.name != application:
            continue
        button = find_button(app, name, showing)
        if button is None and description:
            button = find_button(app, name, showing, True)
        if button is None:
            continue
        if check:
            return True
        action = button.queryAction()
        for index in range(action.nActions):
            if action.getName(index).lower() in ("press", "click", "activate"):
                return action.doAction(index)
    return False


def main():
    import pyatspi

    arguments = sys.argv[1:]
    if len(arguments) not in (2, 3) or (len(arguments) == 3 and arguments[2] not in ("--description", "--check")):
        raise SystemExit("Usage: click-accessible.py APPLICATION NAME [--description|--check]")
    application, name = arguments[:2]
    description = arguments[2:] == ["--description"]
    check = arguments[2:] == ["--check"]
    desktop = pyatspi.Registry.getDesktop(0)
    for _ in range(60):
        if click_button(desktop, application, name, pyatspi.STATE_SHOWING, description, check):
            return
        time.sleep(1)
    action = "find" if check else "activate"
    raise SystemExit(f"Could not {action} {name!r} in {application}")


if __name__ == "__main__":
    main()
