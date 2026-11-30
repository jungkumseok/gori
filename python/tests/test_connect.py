import asyncio

import gori

from harness import GoriTestCase, certs, fingerprint, until


class ConnectTest(GoriTestCase):
    agents = {"alice": ["demo"], "bob": ["demo"], "dave": ["a", "b"]}

    async def test_welcome(self) -> None:
        alice = await self.connect("alice")
        self.assertTrue(alice.connected)
        self.assertEqual(alice.id, fingerprint("alice"))
        self.assertEqual((alice.name, alice.network), ("alice", "demo"))
        self.assertEqual(alice.inbox, gori.inbox_of(alice.id))

    async def test_context_manager(self) -> None:
        async with self.make_client("alice") as alice:
            self.assertTrue(alice.connected)
        self.assertFalse(alice.connected)

    async def test_unregistered(self) -> None:
        with self.assertRaises(gori.AuthError) as caught:
            await self.connect("carol")
        self.assertEqual((caught.exception.code, caught.exception.status), ("UNREGISTERED", 401))
        self.assertIn(fingerprint("carol"), caught.exception.message)

    async def test_network_choice(self) -> None:
        with self.assertRaises(gori.AuthError) as caught:
            await self.connect("dave")
        self.assertEqual(caught.exception.code, "NETWORK_REQUIRED")
        with self.assertRaises(gori.AuthError) as caught:
            await self.connect("dave", network="demo")
        self.assertEqual(caught.exception.code, "NETWORK_FORBIDDEN")
        dave = await self.connect("dave", network="b")
        self.assertEqual(dave.network, "b")

    async def test_pinned_server(self) -> None:
        server_fp = gori.fingerprint_from_pem((certs() / "server.pem").read_text())
        pinned = await self.connect("alice", ca=None, server_fingerprint=server_fp.upper())
        self.assertTrue(pinned.connected)
        with self.assertRaises(gori.AuthError) as caught:
            await self.connect("bob", ca=None, server_fingerprint="ab" * 32)
        self.assertEqual(caught.exception.code, "SERVER_FINGERPRINT_MISMATCH")

    async def test_untrusted_server(self) -> None:
        import ssl

        with self.assertRaises(ssl.SSLCertVerificationError):
            await self.connect("alice", ca=certs() / "bob.pem")

    async def test_connection_refused(self) -> None:
        await self.server.stop()
        with self.assertRaises(OSError):
            await self.connect("alice", reconnect=False)

    async def test_revoked(self) -> None:
        alice = await self.connect("alice")
        closed = asyncio.get_running_loop().create_future()
        alice.on("close", closed.set_result)
        await self.cli("unregister", "alice")
        await self.server.reload()
        self.assertEqual((await asyncio.wait_for(closed, 5))["code"], gori.CloseCode.REVOKED)
        self.assertFalse(alice.connected)

    async def test_superseded(self) -> None:
        first = await self.connect("alice")
        closed = asyncio.get_running_loop().create_future()
        first.on("close", closed.set_result)
        second = await self.connect("alice")
        self.assertEqual((await asyncio.wait_for(closed, 5))["code"], gori.CloseCode.SUPERSEDED)
        self.assertTrue(second.connected)

    async def test_reconnects_and_resubscribes(self) -> None:
        alice = await self.connect("alice", reconnect_initial_delay=0.05)
        bob = await self.connect("bob", reconnect_initial_delay=0.05)
        received: list[object] = []
        await bob.subscribe("news", lambda body, header: received.append(body))
        attempts: list[dict] = []
        alice.on("reconnecting", attempts.append)

        await self.server.stop()
        await until(lambda: not alice.connected and not bob.connected)
        await self.server.start()
        await until(lambda: alice.connected and bob.connected)
        self.assertTrue(attempts)
        # Bob's subscription is restored after the welcome; give its sub frame time to arrive.
        for _ in range(100):
            await alice.publish("news", "after restart")
            await asyncio.sleep(0.02)
            if received:
                break
        self.assertIn("after restart", received)

    async def test_not_connected(self) -> None:
        alice = self.make_client("alice")
        with self.assertRaises(gori.NotConnectedError):
            await alice.publish("x", 1)

    async def test_bad_options(self) -> None:
        with self.assertRaises(ValueError):
            gori.Client(self.server.url)
        with self.assertRaises(ValueError):
            self.make_client("alice", server_fingerprint="nope")
