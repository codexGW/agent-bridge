"""Command-line contract for the desktop helper. No desktop access yet."""

import argparse


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--role", required=True, choices=("atspi", "x11"))
    parser.add_argument("--parent", type=int, metavar="PID")
    args = parser.parse_args()
    print(f"{args.role} helper stub. Desktop support arrives in Milestone 4.")


if __name__ == "__main__":
    main()
