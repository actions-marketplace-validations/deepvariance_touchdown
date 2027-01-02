# The sandbox on Linux

`touchdown doctor` says whether it works. Without it, nothing holds back the tests and commands that run, so it is worth the minute.

1. Install `bubblewrap`: `sudo apt install bubblewrap` on Debian and Ubuntu, `sudo dnf install bubblewrap` on Fedora, `sudo pacman -S bubblewrap` on Arch Linux. On NixOS, add `pkgs.bubblewrap` to `environment.systemPackages`.
2. Ubuntu 24.04 and newer also need a rule for AppArmor, because they let only programs with such a rule make a sandbox. These two commands add it, and it stays after a restart:

   ```sh
   printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile touchdown-bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/touchdown-bwrap
   sudo apparmor_parser -r /etc/apparmor.d/touchdown-bwrap
   ```

   The rule is for `bubblewrap` only, but every program on your computer can start `bubblewrap`. To take it back: `sudo apparmor_parser -R /etc/apparmor.d/touchdown-bwrap`, and delete the file.

Inside a container, or inside the sandbox of another agent, it often cannot work at all. Run Touchdown outside of them.
