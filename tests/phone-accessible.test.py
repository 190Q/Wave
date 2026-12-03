import importlib.util
import pathlib
import sys
import unittest
from unittest.mock import Mock


path = pathlib.Path(__file__).resolve().parent.parent / "scripts" / "click-accessible.py"
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("click_accessible", path)
click_accessible = importlib.util.module_from_spec(spec)
spec.loader.exec_module(click_accessible)


class Node:
    def __init__(self, name, role="", showing=True, children=(), actions=()):
        self.name = name
        self.role = role
        self.showing = showing
        self.children = children
        self.action = Mock(nActions=len(actions))
        self.action.getName.side_effect = lambda index: actions[index]
        self.action.doAction.return_value = True

    def __iter__(self):
        return iter(self.children)

    def getRoleName(self):
        return self.role

    def getState(self):
        return self

    def contains(self, state):
        return self.showing

    def queryAction(self):
        return self.action


class AccessibleClickTests(unittest.TestCase):
    def test_selects_visible_named_button_in_the_requested_application(self):
        other_app = Node("other", children=[Node("Import folder", "button", actions=["press"])])
        hidden = Node("Import folder", "button", showing=False, actions=["press"])
        label = Node("Import folder", "label", actions=["click"])
        target = Node("Import folder", "button", actions=["press"])
        wave = Node("wave-bin", children=[hidden, label, Node("", children=[target])])

        self.assertTrue(click_accessible.click_button([other_app, wave], "wave-bin", "Import folder", 1))
        target.action.doAction.assert_called_once_with(0)
        hidden.action.doAction.assert_not_called()
        label.action.doAction.assert_not_called()
        other_app.children[0].action.doAction.assert_not_called()

    def test_missing_or_non_clickable_controls_do_not_succeed(self):
        button = Node("Select", "button", actions=["scroll"])
        app = Node("xdg-desktop-portal-phosh", children=[button])

        self.assertFalse(click_accessible.click_button([app], "wave-bin", "Select", 1))
        self.assertFalse(click_accessible.click_button([app], app.name, "Missing", 1))
        self.assertFalse(click_accessible.click_button([app], app.name, "Select", 1))
        button.action.doAction.assert_not_called()

    def test_matches_description_after_the_label_but_prefers_an_exact_match(self):
        described = Node("Import folder Add a whole folder at once", "button", actions=["click"])
        exact = Node("Import folder", "button", actions=["press"])
        app = Node("wave-bin", children=[described, exact])
        self.assertTrue(click_accessible.click_button([app], "wave-bin", "Import folder", 1, True))
        exact.action.doAction.assert_called_once_with(0)
        described.action.doAction.assert_not_called()

        app.children = [described]
        self.assertFalse(click_accessible.click_button([app], "wave-bin", "Import folder", 1))
        self.assertTrue(click_accessible.click_button([app], "wave-bin", "Import folder", 1, True))
        described.action.doAction.assert_called_once_with(0)
        self.assertFalse(click_accessible.click_button([app], "wave-bin", "Import", 1))

        described.name = "Import folderAdd a whole folder at once"
        self.assertTrue(click_accessible.click_button([app], "wave-bin", "Import folder", 1, True))

    def test_gtk_push_buttons_and_capitalised_actions_are_supported(self):
        button = Node("Select", "push button", actions=["Press"])
        app = Node("xdg-desktop-portal-phosh", children=[button])
        self.assertTrue(click_accessible.click_button([app], app.name, "Select", 1))
        button.action.doAction.assert_called_once_with(0)


if __name__ == "__main__":
    unittest.main()
