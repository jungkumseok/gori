import asyncio

import gori

from harness import GoriTestCase, until


class MessagingTest(GoriTestCase):
    async def test_publish_subscribe(self) -> None:
        alice = await self.connect("alice")
        bob = await self.connect("bob")
        received: list[tuple] = []

        async def on_status(body, header):
            received.append((body, header["from"]["name"], header["topic"], header["hops"]))

        await bob.subscribe("tasks.status", on_status)
        own: list[object] = []
        await alice.subscribe("tasks.status", lambda body, header: own.append(body))
        await alice.publish("tasks.status", {"state": "started"})
        await until(lambda: received)
        self.assertEqual(received, [({"state": "started"}, "alice", "tasks.status", 0)])
        await asyncio.sleep(0.05)
        self.assertEqual(own, [])  # no echo by default

    async def test_echo(self) -> None:
        alice = await self.connect("alice", echo=True)
        own: list[object] = []
        await alice.subscribe("t", lambda body, header: own.append(body))
        await alice.publish("t", "mine")
        await until(lambda: own == ["mine"])

    async def test_unsubscribe(self) -> None:
        alice = await self.connect("alice")
        bob = await self.connect("bob")
        received: list[object] = []
        unsubscribe = await bob.subscribe("t", lambda body, header: received.append(body))
        await alice.publish("t", 1)
        await until(lambda: received == [1])
        await unsubscribe()
        await alice.publish("t", 2)
        await asyncio.sleep(0.1)
        self.assertEqual(received, [1])

    async def test_direct_messages(self) -> None:
        alice = await self.connect("alice")
        bob = await self.connect("bob")
        received: list[tuple] = []
        await bob.subscribe(bob.inbox, lambda body, header: received.append((body, header["from"]["name"])))
        await alice.send("bob", "hi")
        await alice.send(bob.id, "by fingerprint")
        await until(lambda: len(received) == 2)
        self.assertEqual(received, [("hi", "alice"), ("by fingerprint", "alice")])
        with self.assertRaises(gori.UnreachableError):
            await alice.send("nobody", "x")

    async def test_permissions(self) -> None:
        await self.cli("allow", "alice", "publish", "status.*")
        await self.cli("allow", "alice", "subscribe", "status.*")
        await self.server.reload()
        alice = await self.connect("alice")
        errors: list[Exception] = []
        alice.on("error", errors.append)
        await alice.publish("secrets", "x")
        await until(lambda: errors)
        self.assertIsInstance(errors[0], gori.ForbiddenError)
        with self.assertRaises(gori.ForbiddenError):
            await alice.subscribe("secrets", lambda body, header: None)
        await alice.subscribe("status.a", lambda body, header: None)

    async def test_invalid_topics(self) -> None:
        alice = await self.connect("alice")
        for topic in ("", "_reserved", "x" * 257):
            with self.assertRaises(ValueError):
                await alice.publish(topic, 1)
        with self.assertRaises(ValueError):
            await alice.publish("t", float("nan"))

    async def test_presence(self) -> None:
        alice = await self.connect("alice")
        changes: list[tuple] = []
        alice.on("presence", lambda event: changes.append((event["change"], event["agent"]["name"])))
        bob = await self.connect("bob", description="Bob")
        await until(lambda: ("update", "bob") in changes)
        await bob.close()
        await until(lambda: ("offline", "bob") in changes)
        self.assertEqual(changes[0], ("online", "bob"))
